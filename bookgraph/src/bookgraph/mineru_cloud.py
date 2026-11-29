"""Resumable MinerU cloud import; no language model or browser automation.

The desktop host supplies the credential on stdin, never in argv or checkpoints.
Each invocation performs one bounded step, so closing the app leaves resumable jobs.
"""

from __future__ import annotations

import json
import os
import shutil
import stat
import sys
import tempfile
import time
import xml.etree.ElementTree as ET
import zipfile
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path, PurePosixPath
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlsplit
from urllib.request import HTTPSHandler, Request, build_opener, urlopen

from bookgraph.mineru_assisted import MinerUAssistedError, build_reading_workspace
from bookgraph.utils import validate_slug_id

API_BASE = "https://mineru.net/api/v4"
MAX_DOWNLOAD = 2 * 1024**3
MAX_INFLIGHT_BATCHES = 3


class MinerUCloudError(ValueError):
    """An actionable, credential-free cloud import error."""


def _https(url: str) -> str:
    parsed = urlsplit(url)
    if (parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password
            or parsed.hostname in {"localhost", "127.0.0.1", "::1"}):
        raise MinerUCloudError("MinerU returned an invalid transfer URL.")
    return url


def _network_error(error: Exception) -> MinerUCloudError:
    if isinstance(error, HTTPError):
        if error.code == 401:
            return MinerUCloudError(
                "MinerU API authentication failed (HTTP 401). Check whether your token is valid."
            )
        if error.code == 403:
            return MinerUCloudError(
                "MinerU API denied access (HTTP 403). Check your account's API permissions."
            )
        if error.code == 429:
            return MinerUCloudError("MinerU quota or rate limit reached. Try again later.")
        return MinerUCloudError(f"MinerU request failed (HTTP {error.code}). Try again.")
    return MinerUCloudError("Unable to reach MinerU. Check your connection and try again.")


class _SignedUploadHandler(HTTPSHandler):
    def https_request(self, request: Request) -> Request:
        prepared = super().https_request(request)
        # urllib defaults bodies to form data. OSS signs an empty Content-Type
        # for these upload URLs, so that implicit header invalidates the signature.
        prepared.remove_header("Content-type")
        return prepared


def _transfer_error(error: Exception, operation: str) -> MinerUCloudError:
    if not isinstance(error, HTTPError):
        return MinerUCloudError(
            f"MinerU {operation} could not reach file storage. Check your connection and retry."
        )
    hints = {
        "SignatureDoesNotMatch": "The signed transfer request does not match the storage URL.",
        "AccessDenied": "The storage link may have expired or access was denied.",
        "RequestTimeTooSkewed": "Check your computer's date and time.",
        "RequestHasExpired": "The storage link has expired. Retry the import.",
    }
    try:
        storage_code = ET.fromstring(error.read(16384)).findtext("Code")
    except (ET.ParseError, OSError):
        storage_code = None
    finally:
        error.close()
    # Never surface raw XML, signatures, signed URLs or arbitrary server messages.
    detail = (
        f", {storage_code}). {hints[storage_code]}"
        if storage_code in hints else "). Retry the import."
    )
    return MinerUCloudError(
        f"MinerU {operation} failed at file storage (HTTP {error.code}{detail}"
    )


def api_request(token: str, route: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
    request = Request(
        API_BASE + route,
        data=json.dumps(payload).encode() if payload is not None else None,
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
    )
    try:
        with urlopen(request, timeout=60) as response:
            result = json.load(response)
    except (URLError, OSError) as exc:
        raise _network_error(exc) from None
    except ValueError:
        raise MinerUCloudError("MinerU returned an invalid response. Try again.") from None
    if not isinstance(result, dict) or result.get("code") != 0:
        raise MinerUCloudError("MinerU rejected the request. Check your token and account quota.")
    if not isinstance(result.get("data"), dict):
        raise MinerUCloudError("MinerU response is missing task data.")
    return dict(result["data"])


def upload_file(url: str, path: Path) -> None:
    if path.stat().st_size > 200 * 1024**2:
        raise MinerUCloudError("An upload exceeds MinerU's 200 MB limit.")
    try:
        with path.open("rb") as stream:
            request = Request(_https(url), data=stream, method="PUT", headers={
                "Content-Length": str(path.stat().st_size),
            })
            with build_opener(_SignedUploadHandler()).open(request, timeout=180):
                pass
    except (URLError, OSError) as exc:
        raise _transfer_error(exc, "upload") from None


def download_file(url: str, target: Path) -> None:
    temporary = target.with_suffix(".part")
    try:
        with urlopen(_https(url), timeout=180) as response, temporary.open("wb") as output:
            total = 0
            while block := response.read(1024**2):
                total += len(block)
                if total > MAX_DOWNLOAD:
                    raise MinerUCloudError("MinerU result exceeds the 2 GB download limit.")
                output.write(block)
        temporary.replace(target)
    except (URLError, OSError) as exc:
        raise _transfer_error(exc, "download") from None
    finally:
        temporary.unlink(missing_ok=True)


def _validate_pages(payload: Any, expected_pages: int) -> None:
    pages = payload.get("pdf_info") if isinstance(payload, dict) else None
    if not isinstance(pages, list):
        raise MinerUCloudError("MinerU result has an unsupported layout format.")
    if len(pages) != expected_pages:
        raise MinerUCloudError(
            f"MinerU returned {len(pages)} pages; expected {expected_pages}. "
            "The incomplete result was not imported. Retry the download."
        )
    indexes = [page.get("page_idx") if isinstance(page, dict) else None for page in pages]
    if any(type(index) is not int for index in indexes) or indexes != list(range(expected_pages)):
        raise MinerUCloudError(
            "MinerU returned invalid page indexes. The result was not imported. Retry the download."
        )


def normalize_archive(source: Path, target: Path, *, expected_pages: int) -> None:
    """Keep one pdf_info JSON plus Markdown and the original ZIP for image import."""
    try:
        with zipfile.ZipFile(source) as archive:
            entries = archive.infolist()
            if len(entries) > 100_000 or sum(item.file_size for item in entries) > MAX_DOWNLOAD:
                raise MinerUCloudError("MinerU archive exceeds import limits.")
            for item in entries:
                member = PurePosixPath(item.filename)
                if (member.is_absolute() or ".." in member.parts or "\\" in item.filename
                        or stat.S_ISLNK(item.external_attr >> 16)):
                    raise MinerUCloudError("MinerU archive contains an unsafe path.")
            candidates = [item for item in entries if (
                PurePosixPath(item.filename).name == "layout.json"
                or PurePosixPath(item.filename).name.endswith("_middle.json")
                or PurePosixPath(item.filename).name == "middle.json"
            )]
            markdown = [item for item in entries if item.filename.endswith(".md")]
            if len(candidates) != 1 or len(markdown) != 1:
                raise MinerUCloudError("Expected one MinerU layout JSON and one Markdown result.")
            if candidates[0].file_size > 256 * 1024**2 or markdown[0].file_size > 128 * 1024**2:
                raise MinerUCloudError("MinerU text result exceeds import limits.")
            payload = json.loads(archive.read(candidates[0]))
            _validate_pages(payload, expected_pages)
            target.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(prefix=".cloud-result-", dir=target.parent) as folder:
                staged = Path(folder)
                (staged / "middle.json").write_text(json.dumps(payload), encoding="utf-8")
                (staged / "full.md").write_bytes(archive.read(markdown[0]))
                shutil.copy2(source, staged / "images.zip")
                if target.exists():
                    shutil.rmtree(target)
                staged.replace(target)
    except (zipfile.BadZipFile, ValueError, RuntimeError) as exc:
        if isinstance(exc, MinerUCloudError):
            raise
        raise MinerUCloudError("MinerU returned an invalid result archive.") from None


def _save(path: Path, state: dict[str, Any]) -> None:
    temporary = path.with_suffix(".tmp")
    with temporary.open("w", encoding="utf-8") as output:
        os.chmod(temporary, 0o600)
        json.dump(state, output)
    temporary.replace(path)


@contextmanager
def _import_lock(path: Path) -> Iterator[None]:
    with path.open("a+b") as lock:
        try:
            if sys.platform == "win32":
                import msvcrt

                if path.stat().st_size == 0:
                    lock.write(b"0")
                    lock.flush()
                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise MinerUCloudError("This book is already importing. Wait and try again.") from None
        try:
            yield
        finally:
            if sys.platform == "win32":
                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(lock.fileno(), fcntl.LOCK_UN)


def import_step(workspace: Path, token: str, *, retry: bool = False) -> dict[str, Any]:
    with _import_lock(workspace / "mineru/cloud.lock"):
        return _import_step(workspace, token, retry=retry)


def _poll_job(token: str, remote_id: str, batch_id: str) -> dict[str, Any] | None:
    result = api_request(token, "/extract-results/batch/" + quote(remote_id, safe=""))
    results = result.get("extract_result")
    if results == []:
        return None
    if not isinstance(results, list) or any(not isinstance(item, dict) for item in results):
        raise MinerUCloudError("MinerU returned an invalid batch result. Try again.")
    matches = [item for item in results if item.get("data_id") == batch_id]
    if len(matches) != 1:
        raise MinerUCloudError("MinerU returned an unexpected batch result. Try again.")
    return dict(matches[0])


def _advance_batch(
    root: Path, token: str, batch: dict[str, Any], state: dict[str, Any],
    checkpoint: Path, *, retry: bool,
) -> tuple[str, str]:
    """Advance one selected batch, preserving its independently resumable job."""
    batch_id = batch["batch_id"]
    expected_pages = batch["end_page"] - batch["start_page"] + 1
    jobs = state["jobs"]
    job = jobs.get(batch_id, {})
    source = (root / "upload-batches" / batch["filename"]).resolve(strict=True)
    if source.parent != (root / "upload-batches").resolve():
        raise MinerUCloudError("Invalid upload path in MinerU manifest.")
    if job.get("failed") and not job.get("retry_requested"):
        return ("failed", f"MinerU could not parse {batch_id}. Retry this batch.")
    if job.get("failed"):
        job = {}
    item = None
    if job and not job.get("uploaded"):
        # The PUT may have succeeded before its acknowledgement was checkpointed.
        # Never replace an expired URL until the server confirms no file arrived.
        item = _poll_job(token, job["remote_id"], batch_id)
        if item is None:
            return (
                "running", f"{batch_id}: waiting for MinerU to register the upload…",
            )
        remote_status = item.get("state")
        if remote_status == "waiting-file":
            if time.time() - job.get("created", 0) > 23 * 3600:
                job = {}
            item = None
        elif remote_status in {
            "uploading", "pending", "running", "converting", "done", "failed",
        }:
            job["uploaded"] = True
            job.pop("upload_url", None)
            _save(checkpoint, state)
        else:
            raise MinerUCloudError("MinerU returned an unknown upload state. Try again later.")
    if not job:
        result = api_request(token, "/file-urls/batch", {
            "files": [{"name": source.name, "data_id": batch_id}],
            "model_version": "vlm", "enable_formula": True, "enable_table": True,
            "language": "en",
        })
        urls = result.get("file_urls")
        if not result.get("batch_id") or not isinstance(urls, list) or len(urls) != 1:
            raise MinerUCloudError("MinerU did not return the expected upload URL.")
        job = {"remote_id": result["batch_id"], "upload_url": _https(urls[0]),
               "created": time.time()}
        jobs[batch_id] = job
        _save(checkpoint, state)
    if not job.get("uploaded"):
        upload_file(job["upload_url"], source)
        job["uploaded"] = True
        job.pop("upload_url", None)
        _save(checkpoint, state)
        return ("uploaded", f"Uploaded {batch_id}. Waiting for MinerU…")
    if item is None:
        item = _poll_job(token, job["remote_id"], batch_id)
    if item is None:
        return ("running", f"{batch_id}: waiting for MinerU to register the upload…")
    status = item.get("state", "pending")
    if status == "failed":
        job["failed"] = True
        _save(checkpoint, state)
        return ("failed", f"MinerU could not parse {batch_id}. Retry this batch.")
    if status != "done":
        return ("running", f"{batch_id}: {status}. MinerU is processing your PDF…")
    destination = root / "downloads" / f"{batch_id}.cloud.zip"
    if retry:
        destination.unlink(missing_ok=True)
    if not destination.exists():
        download_file(str(item.get("full_zip_url", "")), destination)
    normalize_archive(
        destination, root / "normalized" / batch_id, expected_pages=expected_pages,
    )
    job["done"] = True
    job["validated_pages"] = expected_pages
    _save(checkpoint, state)
    return ("downloaded", f"Downloaded {batch_id}.")


def _import_step(workspace: Path, token: str, *, retry: bool = False) -> dict[str, Any]:
    if not token.strip() or any(c.isspace() for c in token):
        raise MinerUCloudError("Enter a valid MinerU API token.")
    root = workspace.resolve(strict=True) / "mineru"
    manifest = json.loads((root / "manifest.json").read_text())
    batches = manifest["batches"]
    if not isinstance(batches, list) or not batches:
        raise MinerUCloudError("MinerU workspace has no upload batches.")
    checkpoint = root / "cloud-state.json"
    state = json.loads(checkpoint.read_text()) if checkpoint.exists() else {"jobs": {}}
    jobs = state["jobs"]
    changed = False
    for batch in batches:
        batch_id = validate_slug_id(batch["batch_id"], field_name="batch_id")
        start_page, end_page = batch["start_page"], batch["end_page"]
        if (
            type(start_page) is not int
            or type(end_page) is not int
            or not 1 <= start_page <= end_page
        ):
            raise MinerUCloudError("Invalid page range in MinerU manifest.")
        expected_pages = end_page - start_page + 1
        job = jobs.get(batch_id, {})
        if job.get("done") and job.get("validated_pages") != expected_pages:
            payload = json.loads(
                (root / "normalized" / batch_id / "middle.json").read_text(encoding="utf-8")
            )
            _validate_pages(payload, expected_pages)
            job["validated_pages"] = expected_pages
            changed = True
        elif job.get("failed") and retry:
            # A single Retry click persists intent for all failed batches, even
            # though they may be scheduled in different worker invocations.
            job["retry_requested"] = True
            changed = True
    if changed:
        _save(checkpoint, state)

    def active_count() -> int:
        return sum(
            bool(job) and not job.get("done") and not job.get("failed")
            for batch in batches if (job := jobs.get(batch["batch_id"], {}))
        )

    def progress(status: str, message: str) -> dict[str, Any]:
        active = active_count()
        if active and status in {"uploaded", "downloaded", "running"}:
            message += f" {active} batch(es) in progress (up to {MAX_INFLIGHT_BATCHES} at once)."
        return {
            "status": status, "message": message,
            "completedBatches": sum(bool(jobs.get(b["batch_id"], {}).get("done")) for b in batches),
            "totalBatches": len(batches), "activeBatches": active,
            "maxConcurrentBatches": MAX_INFLIGHT_BATCHES,
        }

    def fill_slot() -> tuple[str, str] | None:
        if active_count() >= MAX_INFLIGHT_BATCHES:
            return None
        for batch in batches:
            job = jobs.get(batch["batch_id"], {})
            if not job or (job.get("failed") and job.get("retry_requested")):
                return _advance_batch(root, token, batch, state, checkpoint, retry=retry)
        return None

    # Fill the remote processing window before waiting for an earlier parse job.
    result = fill_slot()
    if result is not None:
        return progress(*result)
    waiting = []
    for batch in batches:
        job = jobs.get(batch["batch_id"], {})
        if not job or job.get("done") or job.get("failed"):
            continue
        status, message = _advance_batch(root, token, batch, state, checkpoint, retry=retry)
        if status in {"downloaded", "uploaded"}:
            return progress(status, message)
        if status == "running":
            waiting.append(message)
        # A failed remote batch does not stop polling other in-flight batches.
    result = fill_slot()
    if result is not None:
        return progress(*result)
    if waiting:
        failures = sum(bool(jobs.get(b["batch_id"], {}).get("failed")) for b in batches)
        message = waiting[0]
        if failures:
            message += f" {failures} batch(es) failed; other batches are still processing."
        return progress("running", message)
    failed = [b["batch_id"] for b in batches if jobs.get(b["batch_id"], {}).get("failed")]
    if failed:
        return progress(
            "failed", "MinerU could not parse " + ", ".join(failed) + ". Retry these batches.",
        )
    if not all(jobs.get(b["batch_id"], {}).get("done") for b in batches):
        raise MinerUCloudError("MinerU import has an unexpected checkpoint. Retry the import.")
    if not state.get("ready"):
        # Build still follows manifest order, regardless of download order.
        build_reading_workspace(workspace)
    state["ready"] = True
    _save(checkpoint, state)
    return progress("ready", "Your book is ready to read.")


def main() -> int:
    try:
        # Rust writes UTF-8 bytes; Windows text stdin can use a different code page.
        request = json.load(sys.stdin.buffer)
        result = import_step(Path(request["workspace"]), request["token"],
                             retry=request.get("retry") is True)
        print(json.dumps(result))
        return 0
    except (MinerUCloudError, MinerUAssistedError) as exc:
        print(json.dumps({"error": str(exc)}))
    except (OSError, ValueError, KeyError, TypeError):
        print(json.dumps({
            "error": "Unable to read the MinerU workspace or result. Retry the import.",
        }))
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
