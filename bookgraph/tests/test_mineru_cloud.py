from __future__ import annotations

import io
import json
import time
import zipfile
from pathlib import Path
from unittest.mock import patch

import pytest
from pypdf import PdfWriter

from bookgraph.mineru_assisted import prepare_mineru_workspace
from bookgraph.mineru_cloud import MinerUCloudError, import_step, normalize_archive


def workspace(tmp_path: Path, pages: int = 1, *, batch_pages: int = 1) -> Path:
    source = tmp_path / "source.pdf"
    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=100, height=100)
    writer.write(source)
    return prepare_mineru_workspace(
        tmp_path, source, "Cloud", max_pages=batch_pages,
    ).manifest_path.parents[1]


def archive(path: Path, *, unsafe: bool = False) -> None:
    payload = {"pdf_info": [{"page_idx": 0, "para_blocks": [
        {"type": "title", "content": "Chapter"}, {"type": "text", "content": "Read me."},
    ]}]}
    with zipfile.ZipFile(path, "w") as output:
        output.writestr("nested/layout.json", json.dumps(payload))
        output.writestr("nested/full.md", "# Chapter\n\nRead me.\n")
        output.writestr("nested/model.json", "{}")
        output.writestr("nested/content_list.json", "[]")
        if unsafe:
            output.writestr("../escape.png", b"image")


def test_upload_poll_download_build_and_resume_without_reupload(tmp_path: Path) -> None:
    root = workspace(tmp_path)
    responses = [
        {"batch_id": "remote-id", "file_urls": ["https://upload.example/pdf"]},
        {"extract_result": [{"data_id": "batch-001", "state": "running"}]},
        {"extract_result": [{"data_id": "batch-001", "state": "done",
                             "full_zip_url": "https://cdn.example/result.zip"}]},
    ]
    def download(_url: str, target: Path) -> None:
        archive(target)

    with patch("bookgraph.mineru_cloud.api_request", side_effect=responses) as api, \
         patch("bookgraph.mineru_cloud.upload_file") as upload, \
         patch("bookgraph.mineru_cloud.download_file", side_effect=download):
        assert import_step(root, "secret")["status"] == "uploaded"
        assert import_step(root, "secret")["status"] == "running"
        assert import_step(root, "secret")["completedBatches"] == 1
        assert import_step(root, "secret")["status"] == "ready"
        assert import_step(root, "secret")["status"] == "ready"
    assert upload.call_count == 1
    assert api.call_count == 3
    assert "secret" not in (root / "mineru/cloud-state.json").read_text()
    assert (root / "sources/sections/cloud/sections.jsonl").is_file()


def test_network_failure_preserves_job_and_completed_batches(tmp_path: Path) -> None:
    root = workspace(tmp_path)
    with patch("bookgraph.mineru_cloud.api_request", return_value={
        "batch_id": "remote-id", "file_urls": ["https://upload.example/pdf"],
    }), patch("bookgraph.mineru_cloud.upload_file", side_effect=MinerUCloudError("Network error")):
        with pytest.raises(MinerUCloudError, match="Network"):
            import_step(root, "secret")
    with patch("bookgraph.mineru_cloud.api_request", return_value={
        "extract_result": [{"data_id": "batch-001", "state": "waiting-file"}],
    }) as api, \
         patch("bookgraph.mineru_cloud.upload_file") as upload:
        assert import_step(root, "secret")["status"] == "uploaded"
    assert api.call_args.args[1] == "/extract-results/batch/remote-id"
    upload.assert_called_once()


def test_failed_job_requires_explicit_retry(tmp_path: Path) -> None:
    root = workspace(tmp_path)
    with patch("bookgraph.mineru_cloud.api_request", return_value={
        "batch_id": "remote-id", "file_urls": ["https://upload.example/pdf"],
    }), patch("bookgraph.mineru_cloud.upload_file"):
        import_step(root, "secret")
    with patch("bookgraph.mineru_cloud.api_request", return_value={
        "extract_result": [{"data_id": "batch-001", "state": "failed"}],
    }):
        assert import_step(root, "secret")["status"] == "failed"
    with patch("bookgraph.mineru_cloud.api_request") as api:
        assert import_step(root, "secret")["status"] == "failed"
        api.assert_not_called()
    with patch("bookgraph.mineru_cloud.api_request", return_value={
        "batch_id": "new-id", "file_urls": ["https://upload.example/new"],
    }), patch("bookgraph.mineru_cloud.upload_file"):
        assert import_step(root, "secret", retry=True)["status"] == "uploaded"


def test_normalization_selects_structure_and_rejects_unsafe_zip(tmp_path: Path) -> None:
    source = tmp_path / "result.zip"
    archive(source)
    target = tmp_path / "normalized"
    normalize_archive(source, target, expected_pages=1)
    assert [p.name for p in target.glob("*.json")] == ["middle.json"]
    assert (target / "full.md").read_text().startswith("# Chapter")
    archive(source, unsafe=True)
    with pytest.raises(MinerUCloudError, match="unsafe"):
        normalize_archive(source, tmp_path / "unsafe", expected_pages=1)
    assert not (tmp_path / "escape.png").exists()


def test_api_auth_errors_do_not_expose_credentials_or_response() -> None:
    from urllib.error import HTTPError

    from bookgraph.mineru_cloud import api_request

    error = HTTPError("https://mineru.net", 401, "secret", {}, io.BytesIO(b"secret"))
    with patch("bookgraph.mineru_cloud.urlopen", side_effect=error):
        with pytest.raises(MinerUCloudError, match="token") as caught:
            api_request("secret", "/file-urls/batch", {})
    assert "secret" not in str(caught.value)


def test_upload_streams_pdf_without_sending_api_token_to_storage(tmp_path: Path) -> None:
    from urllib.request import HTTPSHandler
    from urllib.response import addinfourl

    from bookgraph.mineru_cloud import upload_file

    source = tmp_path / "sample.pdf"
    source.write_bytes(b"%PDF-1.7\nbinary-data")
    requests = []
    bodies = []
    def transport(_handler, request):
        requests.append(request)
        bodies.append(request.data.read())
        response = addinfourl(io.BytesIO(), {}, request.full_url, code=200)
        response.msg = "OK"
        return response

    # Intercept after urllib's header processing, not before it in urlopen().
    with patch.object(HTTPSHandler, "https_open", new=transport):
        upload_file("https://storage.example/signed?signature=example", source)
    request = requests[0]
    assert request.method == "PUT"
    assert request.get_header("Authorization") is None
    assert request.get_header("Content-type") is None
    assert request.get_header("Content-length") == str(source.stat().st_size)
    assert bodies == [source.read_bytes()]
    assert request.data.closed  # stream lifetime ends after the upload


def test_upload_signature_error_is_distinguished_from_api_token_error(tmp_path: Path) -> None:
    from urllib.request import HTTPSHandler
    from urllib.response import addinfourl

    from bookgraph.mineru_cloud import upload_file

    source = tmp_path / "sample.pdf"
    source.write_bytes(b"%PDF")
    def transport(_handler, request):
        response = addinfourl(io.BytesIO(
            b"<Error><Code>SignatureDoesNotMatch</Code><Signature>secret</Signature></Error>"
        ), {}, request.full_url, code=403)
        response.msg = "Forbidden"
        return response

    with patch.object(HTTPSHandler, "https_open", new=transport):
        with pytest.raises(MinerUCloudError, match="upload.*SignatureDoesNotMatch") as caught:
            upload_file("https://storage.example/signed?Signature=secret", source)
    assert "secret" not in str(caught.value)
    assert "Check your API token" not in str(caught.value)


def test_completed_batch_survives_retry_of_second_batch(tmp_path: Path) -> None:
    root = workspace(tmp_path, pages=2)
    responses = [
        {"batch_id": "first", "file_urls": ["https://storage.example/first"]},
        {"extract_result": [{"data_id": "batch-001", "state": "done",
                             "full_zip_url": "https://cdn.example/first"}]},
        {"batch_id": "second", "file_urls": ["https://storage.example/second"]},
        {"extract_result": [{"data_id": "batch-002", "state": "failed"}]},
        {"batch_id": "retry-second", "file_urls": ["https://storage.example/retry"]},
    ]
    with patch("bookgraph.mineru_cloud.MAX_INFLIGHT_BATCHES", 1), \
         patch("bookgraph.mineru_cloud.api_request", side_effect=responses) as api, \
         patch("bookgraph.mineru_cloud.upload_file") as upload, \
         patch("bookgraph.mineru_cloud.download_file", side_effect=lambda _, path: archive(path)):
        import_step(root, "secret")
        import_step(root, "secret")
        import_step(root, "secret")
        assert import_step(root, "secret")["status"] == "failed"
        assert import_step(root, "secret", retry=True)["completedBatches"] == 1
    assert upload.call_count == 3
    assert api.call_args.args[2]["files"][0]["data_id"] == "batch-002"


def test_concurrent_import_is_rejected_and_lock_releases(tmp_path: Path) -> None:
    from bookgraph.mineru_cloud import _import_lock

    root = workspace(tmp_path)
    with _import_lock(root / "mineru/cloud.lock"):
        with pytest.raises(MinerUCloudError, match="already importing"):
            import_step(root, "secret")
    with patch("bookgraph.mineru_cloud.api_request", return_value={
        "batch_id": "remote", "file_urls": ["https://storage.example/pdf"],
    }), patch("bookgraph.mineru_cloud.upload_file"):
        assert import_step(root, "secret")["status"] == "uploaded"


@pytest.mark.parametrize("indexes", [[0], [0, 0], [0, 2], [1, 0], [0, True], [0, None]])
def test_rejects_incomplete_or_invalid_pages_without_publishing(
    tmp_path: Path, indexes: list[object],
) -> None:
    root = workspace(tmp_path, pages=2, batch_pages=2)
    def download(_url: str, path: Path) -> None:
        payload = {"pdf_info": [{"page_idx": index, "para_blocks": []} for index in indexes]}
        with zipfile.ZipFile(path, "w") as output:
            output.writestr("layout.json", json.dumps(payload))
            output.writestr("full.md", "Incomplete result")

    responses = [
        {"batch_id": "remote", "file_urls": ["https://storage.example/upload"]},
        {"extract_result": [{"data_id": "batch-001", "state": "done",
                             "full_zip_url": "https://cdn.example/result"}]},
    ]
    with patch("bookgraph.mineru_cloud.api_request", side_effect=responses), \
         patch("bookgraph.mineru_cloud.upload_file"), \
         patch("bookgraph.mineru_cloud.download_file", side_effect=download):
        import_step(root, "secret")
        with pytest.raises(MinerUCloudError, match="pages|page indexes"):
            import_step(root, "secret")
    state = json.loads((root / "mineru/cloud-state.json").read_text())
    assert not state.get("ready")
    assert not state["jobs"]["batch-001"].get("done")
    assert not (root / "mineru/normalized/batch-001").exists()


def test_worker_reads_unicode_paths_independently_of_windows_stdin_encoding() -> None:
    from bookgraph.mineru_cloud import main

    path = "C:/Users/Bảo/Books/Sách"
    payload = json.dumps({"workspace": path, "token": "secret"}, ensure_ascii=False).encode()
    stdin = io.TextIOWrapper(io.BytesIO(payload), encoding="cp1252")
    with patch("bookgraph.mineru_cloud.sys.stdin", stdin), \
         patch("bookgraph.mineru_cloud.import_step", return_value={"status": "ready"}) as step:
        assert main() == 0
    assert step.call_args.args[0] == Path(path)


def test_complete_multi_page_result_builds_successfully(tmp_path: Path) -> None:
    root = workspace(tmp_path, pages=2, batch_pages=2)
    def download(_url: str, path: Path) -> None:
        pages = [{"page_idx": index, "para_blocks": [
            {"type": "title", "content": f"Chapter {index + 1}"},
            {"type": "text", "content": "Read me."},
        ]} for index in range(2)]
        with zipfile.ZipFile(path, "w") as output:
            output.writestr("layout.json", json.dumps({"pdf_info": pages}))
            output.writestr("full.md", "# Chapter 1\n\nRead me.\n\n# Chapter 2\n\nRead me.\n")

    responses = [
        {"batch_id": "remote", "file_urls": ["https://storage.example/upload"]},
        {"extract_result": [{"data_id": "batch-001", "state": "done",
                             "full_zip_url": "https://cdn.example/result"}]},
    ]
    with patch("bookgraph.mineru_cloud.api_request", side_effect=responses), \
         patch("bookgraph.mineru_cloud.upload_file"), \
         patch("bookgraph.mineru_cloud.download_file", side_effect=download):
        import_step(root, "secret")
        assert import_step(root, "secret")["completedBatches"] == 1
        assert import_step(root, "secret")["status"] == "ready"
    report = json.loads((root / "mineru/normalized/build-report.json").read_text())
    assert report["pages"] == 2


def test_old_ready_checkpoint_does_not_bypass_page_validation(tmp_path: Path) -> None:
    root = workspace(tmp_path, pages=2, batch_pages=2)
    normalized = root / "mineru/normalized/batch-001"
    normalized.mkdir()
    (normalized / "middle.json").write_text(json.dumps({"pdf_info": [{"page_idx": 0}]}))
    (root / "mineru/cloud-state.json").write_text(json.dumps({
        "ready": True, "jobs": {"batch-001": {"done": True, "uploaded": True}},
    }))
    with pytest.raises(MinerUCloudError, match="expected 2"):
        import_step(root, "secret")


def uncertain_upload(root: Path, *, expired: bool = True) -> None:
    state = {"jobs": {"batch-001": {
        "remote_id": "existing-job", "upload_url": "https://storage.example/old",
        "created": time.time() - (24 * 3600 if expired else 60),
    }}}
    (root / "mineru/cloud-state.json").write_text(json.dumps(state))


@pytest.mark.parametrize("expired", [False, True])
@pytest.mark.parametrize("status", ["pending", "running", "converting", "uploading", "done"])
def test_uncertain_upload_checks_existing_job_before_any_reupload(
    tmp_path: Path, status: str, expired: bool,
) -> None:
    root = workspace(tmp_path)
    uncertain_upload(root, expired=expired)
    result = {"extract_result": [{"data_id": "batch-001", "state": status,
                                  "full_zip_url": "https://cdn.example/result"}]}
    with patch("bookgraph.mineru_cloud.api_request", return_value=result) as api, \
         patch("bookgraph.mineru_cloud.upload_file") as upload, \
         patch("bookgraph.mineru_cloud.download_file", side_effect=lambda _, p: archive(p)):
        progress = import_step(root, "secret")
    upload.assert_not_called()
    api.assert_called_once_with("secret", "/extract-results/batch/existing-job")
    assert progress["status"] == ("downloaded" if status == "done" else "running")
    state = json.loads((root / "mineru/cloud-state.json").read_text())
    assert state["jobs"]["batch-001"]["uploaded"]


def test_only_replaces_expired_upload_after_remote_confirms_waiting_file(tmp_path: Path) -> None:
    root = workspace(tmp_path)
    uncertain_upload(root)
    responses = [
        {"extract_result": [{"data_id": "batch-001", "state": "waiting-file"}]},
        {"batch_id": "replacement", "file_urls": ["https://storage.example/new"]},
    ]
    with patch("bookgraph.mineru_cloud.api_request", side_effect=responses) as api, \
         patch("bookgraph.mineru_cloud.upload_file") as upload:
        assert import_step(root, "secret")["status"] == "uploaded"
    assert [call.args[1] for call in api.call_args_list] == [
        "/extract-results/batch/existing-job", "/file-urls/batch",
    ]
    assert upload.call_args.args[0] == "https://storage.example/new"


@pytest.mark.parametrize("result", [None, {"extract_result": []}])
def test_uncertain_remote_state_never_creates_a_duplicate_task(
    tmp_path: Path, result: dict[str, object] | None,
) -> None:
    root = workspace(tmp_path)
    uncertain_upload(root)
    with patch("bookgraph.mineru_cloud.api_request", return_value=result,
               side_effect=MinerUCloudError("Network error") if result is None else None) as api, \
         patch("bookgraph.mineru_cloud.upload_file") as upload:
        if result is None:
            with pytest.raises(MinerUCloudError, match="Network error"):
                import_step(root, "secret")
        else:
            assert import_step(root, "secret")["status"] == "running"
    api.assert_called_once_with("secret", "/extract-results/batch/existing-job")
    upload.assert_not_called()
    state = json.loads((root / "mineru/cloud-state.json").read_text())
    assert state["jobs"]["batch-001"]["remote_id"] == "existing-job"


class CloudService:
    """Model remote state per file so polling order is observable, not prescribed."""

    def __init__(self) -> None:
        self.states: dict[str, str] = {}
        self.calls: list[tuple[str, str]] = []
        self.uploads: list[str] = []
        self.downloads: list[str] = []

    def request(self, _token: str, route: str, payload=None):
        if payload is not None:
            batch_id = payload["files"][0]["data_id"]
            self.calls.append(("submit", batch_id))
            self.states[batch_id] = "waiting-file"
            return {"batch_id": batch_id, "file_urls": [f"https://storage.example/{batch_id}"]}
        batch_id = route.rsplit("/", 1)[-1]
        self.calls.append(("poll", batch_id))
        return {"extract_result": [{
            "data_id": batch_id, "state": self.states[batch_id],
            "full_zip_url": f"https://cdn.example/{batch_id}",
        }]}

    def upload(self, url: str, _source: Path) -> None:
        batch_id = url.rsplit("/", 1)[-1]
        self.uploads.append(batch_id)
        self.states[batch_id] = "running"

    def download(self, url: str, path: Path) -> None:
        self.downloads.append(url.rsplit("/", 1)[-1])
        archive(path)


@pytest.fixture
def cloud():
    remote = CloudService()
    with patch("bookgraph.mineru_cloud.api_request", side_effect=remote.request), \
         patch("bookgraph.mineru_cloud.upload_file", side_effect=remote.upload), \
         patch("bookgraph.mineru_cloud.download_file", side_effect=remote.download):
        yield remote


def test_submits_three_batches_before_waiting_for_parse(tmp_path: Path, cloud) -> None:
    root = workspace(tmp_path, pages=4)
    for _ in range(3):
        assert import_step(root, "secret")["status"] == "uploaded"
    assert cloud.calls == [("submit", f"batch-{i:03d}") for i in range(1, 4)]
    assert import_step(root, "secret")["status"] == "running"
    assert len(cloud.uploads) == 3
    assert "batch-004" not in cloud.states


def test_downloads_later_finished_batch_and_refills_free_slot(tmp_path: Path, cloud) -> None:
    root = workspace(tmp_path, pages=4)
    for _ in range(3):
        import_step(root, "secret")
    cloud.states["batch-002"] = "done"
    result = import_step(root, "secret")
    assert result["status"] == "downloaded"
    assert result["completedBatches"] == 1
    assert cloud.downloads == ["batch-002"]
    assert import_step(root, "secret")["status"] == "uploaded"
    assert cloud.uploads == [f"batch-{i:03d}" for i in range(1, 5)]
    # Finish out of order, but preserve source order in the final book.
    cloud.states.update({batch: "done" for batch in cloud.states})
    for _ in range(4):
        result = import_step(root, "secret")
    assert result["status"] == "ready"
    assert len(cloud.uploads) == len(set(cloud.uploads)) == 4
    report = json.loads((root / "mineru/normalized/build-report.json").read_text())
    assert report["pages"] == 4
    document = json.loads((root / "sources/parsed/cloud/document.json").read_text())
    assert sorted({block["page_idx"] for block in document["blocks"]}) == [0, 1, 2, 3]


def test_failed_batch_does_not_block_other_results_or_auto_retry(tmp_path: Path, cloud) -> None:
    root = workspace(tmp_path, pages=4)
    for _ in range(3):
        import_step(root, "secret")
    cloud.states["batch-001"] = "failed"
    cloud.states["batch-002"] = "done"
    assert import_step(root, "secret")["status"] == "downloaded"
    assert import_step(root, "secret")["status"] == "uploaded"
    cloud.states.update({"batch-003": "done", "batch-004": "done"})
    import_step(root, "secret")
    import_step(root, "secret")
    assert import_step(root, "secret")["status"] == "failed"
    assert cloud.uploads.count("batch-001") == 1
    assert import_step(root, "secret", retry=True)["status"] == "uploaded"
    assert cloud.uploads.count("batch-001") == 2
    assert len(cloud.downloads) == 3


def test_existing_serial_checkpoint_resumes_without_resubmitting_first_job(tmp_path: Path, cloud):
    root = workspace(tmp_path, pages=4)
    uncertain_upload(root, expired=False)
    state_path = root / "mineru/cloud-state.json"
    state = json.loads(state_path.read_text())
    state["jobs"]["batch-001"]["remote_id"] = "batch-001"
    state["jobs"]["batch-001"]["uploaded"] = True
    state_path.write_text(json.dumps(state))
    cloud.states["batch-001"] = "running"
    import_step(root, "secret")
    import_step(root, "secret")
    assert cloud.uploads == ["batch-002", "batch-003"]
    assert import_step(root, "secret")["status"] == "running"
    assert "batch-004" not in cloud.states


def test_multiple_explicit_retries_survive_across_steps(tmp_path: Path, cloud) -> None:
    root = workspace(tmp_path, pages=3)
    for _ in range(3):
        import_step(root, "secret")
    cloud.states.update({batch: "failed" for batch in cloud.states})
    assert import_step(root, "secret")["status"] == "failed"
    assert import_step(root, "secret", retry=True)["status"] == "uploaded"
    assert import_step(root, "secret")["status"] == "uploaded"
    assert import_step(root, "secret")["status"] == "uploaded"
    assert len(cloud.uploads) == 6
