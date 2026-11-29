"""Optional browser-safe REST adapter over :mod:`bookgraph.mcp.service`.

Business logic remains in the pure MCP service facade. This module only validates
HTTP input, removes workspace-internal paths, maps expected errors to HTTP responses,
and serves allowlisted staged images. Install it with ``bookgraph[http]``.
"""

from __future__ import annotations

import threading
import re
from collections.abc import Callable
from pathlib import Path
from typing import Any, cast

from bookgraph.formula_repairs import RepairKind, accept_repair, get_accepted_repair, repair_content
from bookgraph.mcp import service
from bookgraph.mcp.errors import (
    ConceptNotFoundError,
    InvalidIdError,
    PlanNotFoundError,
    ReadingServiceError,
    SectionNotFoundError,
    SectionsNotFoundError,
)
from bookgraph.reading_position import reading_position
from bookgraph.repair_jobs import get_repair_job, start_repair_job
from bookgraph.translations import validate_lang
from bookgraph.utils import validate_slug_id
from bookgraph.workspace import WorkspacePaths

_ALLOWED_IMAGE_TYPES = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
}


def create_app(
    workspace: WorkspacePaths,
    *,
    bearer_token: str | None = None,
    translation_action_token: str | None = None,
    allowed_origins: tuple[str, ...] | None = None,
) -> Any:
    """Create the optional ASGI app without leaking Starlette into core service code.

    ``bearer_token`` is intended for a desktop host that launches this server on a
    loopback port. It is deliberately optional so the Vite development proxy and
    existing command-line workflow remain usable. A packaged desktop application
    must supply a freshly generated token. ``translation_action_token`` separately
    authorizes the durable, provider-costing translation POST endpoints; without it,
    those endpoints are disabled.
    """

    try:
        from starlette.applications import Starlette
        from starlette.concurrency import run_in_threadpool
        from starlette.middleware import Middleware
        from starlette.middleware.base import BaseHTTPMiddleware
        from starlette.middleware.cors import CORSMiddleware
        from starlette.requests import Request
        from starlette.responses import FileResponse, JSONResponse
        from starlette.routing import Route
    except ImportError as exc:  # pragma: no cover - exercised only without optional extra
        raise RuntimeError("HTTP API requires the 'http' extra: install bookgraph[http]") from exc

    def response(call: Callable[[], Any]) -> Any:
        try:
            return JSONResponse(_public_view(call()))
        except InvalidIdError as exc:
            return _error(JSONResponse, 422, "validation_error", str(exc))
        except (
            PlanNotFoundError,
            SectionNotFoundError,
            SectionsNotFoundError,
            ConceptNotFoundError,
        ) as exc:
            return _error(JSONResponse, 404, "not_found", str(exc))
        except ReadingServiceError as exc:
            return _error(JSONResponse, 400, "service_error", str(exc))

    async def authorize(request: Request, call_next: Callable[[Request], Any]) -> Any:
        if bearer_token is not None:
            expected = f"Bearer {bearer_token}"
            if request.headers.get("authorization") != expected:
                return _error(JSONResponse, 401, "unauthorized", "Authentication is required.")
        if request.method == "POST" and request.url.path.endswith(("/coverage", "/next", "/retry")):
            if translation_action_token is None:
                return _error(JSONResponse, 403, "action_not_approved", "Translation generation is not enabled.")
            if request.headers.get("x-bookgraph-translation-action") != translation_action_token:
                return _error(JSONResponse, 403, "action_not_approved", "Translation action approval is required.")
        return await call_next(request)

    async def documents(_request: Request) -> Any:
        return response(lambda: service.list_documents(workspace))

    async def section(request: Request) -> Any:
        include_blocks = request.query_params.get("include_blocks") == "true"
        return response(
            lambda: _section_view(
                workspace,
                request.path_params["doc_id"],
                request.path_params["section_id"],
                include_blocks=include_blocks,
            )
        )

    async def outline(request: Request) -> Any:
        return response(
            lambda: service.get_outline(workspace, request.path_params["doc_id"])
        )

    async def section_tree(request: Request) -> Any:
        return response(
            lambda: service.get_section_tree(
                workspace, request.path_params["doc_id"], request.path_params["section_id"]
            )
        )

    async def context(request: Request) -> Any:
        return response(
            lambda: service.get_context(
                workspace, request.path_params["doc_id"], request.path_params["section_id"]
            )
        )

    async def plans(_request: Request) -> Any:
        return response(lambda: service.list_plans(workspace))

    async def document_progress(request: Request) -> Any:
        return response(
            lambda: service.get_document_progress(workspace, request.path_params["doc_id"])
        )

    async def document_reading_position(request: Request) -> Any:
        section_id = None
        if request.method == "PUT":
            try:
                payload = await request.json()
            except ValueError:
                return _error(JSONResponse, 400, "service_error", "Expected a JSON object.")
            if not isinstance(payload, dict) or not isinstance(payload.get("section_id"), str):
                return _error(JSONResponse, 400, "service_error", "section_id must be a string.")
            section_id = payload["section_id"]
        return response(lambda: reading_position(
            workspace, request.path_params["doc_id"], section_id=section_id,
            update=request.method != "GET",
        ))

    async def complete_document(request: Request) -> Any:
        return response(
            lambda: service.complete_document_reading(workspace, request.path_params["doc_id"])
        )

    async def plan_progress(request: Request) -> Any:
        return response(
            lambda: service.get_plan_progress(workspace, request.path_params["plan_id"])
        )

    async def next_section(request: Request) -> Any:
        return response(
            lambda: service.get_next_section(workspace, request.path_params["plan_id"])
        )

    async def mark_read(request: Request) -> Any:
        return response(
            lambda: service.mark_read(
                workspace, request.path_params["plan_id"], request.path_params["section_id"]
            )
        )

    async def translation(request: Request) -> Any:
        return response(
            lambda: service.get_section_translation(
                workspace,
                request.path_params["doc_id"],
                request.path_params["section_id"],
                _translation_lang(request.path_params["lang"]),
                include_content=True,
            )
        )

    active_workers: set[tuple[str, str]] = set()
    workers_guard = threading.Lock()

    def start_worker(doc_id: str, lang: str) -> None:
        key = (doc_id, lang)
        with workers_guard:
            if key in active_workers:
                return
            active_workers.add(key)

        def run() -> None:
            try:
                service.run_requested_translations(workspace, doc_id, lang)
            finally:
                with workers_guard:
                    active_workers.discard(key)

        threading.Thread(
            target=run,
            daemon=True,
            name=f"bookgraph-translation-{doc_id}-{lang}",
        ).start()

    async def translation_coverage(request: Request) -> Any:
        return response(
            lambda: service.get_translation_coverage(
                workspace,
                request.path_params["doc_id"],
                _translation_lang(request.path_params["lang"]),
            )
        )

    async def start_translation_coverage(request: Request) -> Any:
        try:
            payload = await request.json()
            if not isinstance(payload, dict) or isinstance(payload.get("percent"), bool):
                raise ReadingServiceError("Request body must contain an integer percent.")
            percent = payload.get("percent")
            if not isinstance(percent, int):
                raise ReadingServiceError("Request body must contain an integer percent.")
            lang = _translation_lang(request.path_params["lang"])
            view = service.request_translation_coverage(
                workspace, request.path_params["doc_id"], lang, percent
            )
            start_worker(request.path_params["doc_id"], lang)
            return JSONResponse(_public_view(view))
        except InvalidIdError as exc:
            return _error(JSONResponse, 422, "validation_error", str(exc))
        except ReadingServiceError as exc:
            return _error(JSONResponse, 400, "service_error", str(exc))

    async def translate_next(request: Request) -> Any:
        try:
            payload = await request.json()
            section_id = payload.get("current_section_id") if isinstance(payload, dict) else None
            if not isinstance(section_id, str):
                raise ReadingServiceError("Request body must contain current_section_id.")
            lang = _translation_lang(request.path_params["lang"])
            view = service.request_next_translation(
                workspace,
                request.path_params["doc_id"],
                lang,
                section_id,
            )
            start_worker(request.path_params["doc_id"], lang)
            return JSONResponse(_public_view(view))
        except InvalidIdError as exc:
            return _error(JSONResponse, 422, "validation_error", str(exc))
        except ReadingServiceError as exc:
            return _error(JSONResponse, 400, "service_error", str(exc))

    async def retry_translation(request: Request) -> Any:
        try:
            payload = await request.json()
            section_id = payload.get("section_id") if isinstance(payload, dict) else None
            force = payload.get("force", False) if isinstance(payload, dict) else False
            if not isinstance(section_id, str):
                raise ReadingServiceError("Request body must contain section_id.")
            if not isinstance(force, bool):
                raise ReadingServiceError("force must be a boolean.")
            lang = _translation_lang(request.path_params["lang"])
            view = service.retry_translation_section(
                workspace,
                request.path_params["doc_id"],
                lang,
                section_id,
                force=force,
            )
            start_worker(request.path_params["doc_id"], lang)
            return JSONResponse(_public_view(view))
        except InvalidIdError as exc:
            return _error(JSONResponse, 422, "validation_error", str(exc))
        except ReadingServiceError as exc:
            return _error(JSONResponse, 400, "service_error", str(exc))

    async def repair_section_formula(request: Request) -> Any:
        try:
            payload = await request.json()
            formula = payload.get("content") if isinstance(payload, dict) else None
            context = payload.get("context", "") if isinstance(payload, dict) else ""
            kind = payload.get("kind", "formula") if isinstance(payload, dict) else "formula"
            if not isinstance(formula, str) or not isinstance(context, str) or kind not in {"formula", "markdown", "region"}:
                raise ReadingServiceError("Request body must contain content, optional text context, and a valid kind.")
            return JSONResponse(
                _public_view(
                    await run_in_threadpool(
                        repair_content, workspace,
                        request.path_params["doc_id"],
                        request.path_params["section_id"],
                        formula,
                        context,
                        cast(RepairKind, kind),
                    )
                )
            )
        except ReadingServiceError as exc:
            return _error(JSONResponse, 400, "service_error", str(exc))

    async def start_section_repair(request: Request) -> Any:
        try:
            payload = await request.json()
            content = payload.get("content") if isinstance(payload, dict) else None
            context = payload.get("context", "") if isinstance(payload, dict) else ""
            kind = payload.get("kind", "formula") if isinstance(payload, dict) else "formula"
            if (not isinstance(content, str) or not isinstance(context, str)
                    or kind not in {"formula", "markdown", "region"}):
                raise ReadingServiceError("Invalid repair request.")
            job = start_repair_job(
                workspace, request.path_params["doc_id"], request.path_params["section_id"],
                content, context, cast(RepairKind, kind),
            )
            return JSONResponse(_public_view(job), status_code=202)
        except ReadingServiceError as exc:
            return _error(JSONResponse, 400, "service_error", str(exc))

    async def section_repair_job(request: Request) -> Any:
        return response(lambda: get_repair_job(
            workspace, request.path_params["doc_id"], request.path_params["section_id"],
            request.path_params["job_id"],
        ))

    async def accepted_section_repair(request: Request) -> Any:
        return response(
            lambda: get_accepted_repair(
                workspace, request.path_params["doc_id"], request.path_params["section_id"]
            )
        )

    async def accept_section_repair(request: Request) -> Any:
        try:
            payload = await request.json()
            source_hash = payload.get("source_hash") if isinstance(payload, dict) else None
            if not isinstance(source_hash, str):
                raise ReadingServiceError("Request body must contain source_hash.")
            return JSONResponse(
                _public_view(
                    accept_repair(
                        workspace,
                        request.path_params["doc_id"],
                        request.path_params["section_id"],
                        source_hash,
                    )
                )
            )
        except ReadingServiceError as exc:
            return _error(JSONResponse, 400, "service_error", str(exc))

    async def concept(request: Request) -> Any:
        return response(lambda: service.get_concept(workspace, request.path_params["concept"]))

    async def asset(request: Request) -> Any:
        doc_id = request.path_params["doc_id"]
        asset_path = request.path_params["asset_path"]
        try:
            path, content_type = _asset_path(workspace, doc_id, asset_path)
        except ValueError as exc:
            return _error(JSONResponse, 404, "not_found", str(exc))
        return FileResponse(path, media_type=content_type)

    routes = [
        Route("/api/documents", documents, methods=["GET"]),
        Route("/api/documents/{doc_id:str}/progress", document_progress, methods=["GET"]),
        Route("/api/documents/{doc_id:str}/reading-position", document_reading_position,
              methods=["GET", "PUT", "DELETE"]),
        Route("/api/documents/{doc_id:str}/complete", complete_document, methods=["POST"]),
        Route(
            "/api/documents/{doc_id:str}/sections/{section_id:str}", section, methods=["GET"]
        ),
        Route("/api/documents/{doc_id:str}/outline", outline, methods=["GET"]),
        Route(
            "/api/documents/{doc_id:str}/sections/{section_id:str}/tree",
            section_tree,
            methods=["GET"],
        ),
        Route(
            "/api/documents/{doc_id:str}/sections/{section_id:str}/context",
            context,
            methods=["GET"],
        ),
        Route("/api/plans", plans, methods=["GET"]),
        Route(
            "/api/plans/{plan_id:str}/progress", plan_progress, methods=["GET"]
        ),
        Route("/api/plans/{plan_id:str}/next", next_section, methods=["GET"]),
        Route(
            "/api/plans/{plan_id:str}/sections/{section_id:str}/read",
            mark_read,
            methods=["POST"],
        ),
        Route(
            "/api/documents/{doc_id:str}/sections/{section_id:str}/translations/{lang:str}",
            translation,
            methods=["GET"],
        ),
        Route(
            "/api/documents/{doc_id:str}/translations/{lang:str}/coverage",
            translation_coverage,
            methods=["GET"],
        ),
        Route(
            "/api/documents/{doc_id:str}/translations/{lang:str}/coverage",
            start_translation_coverage,
            methods=["POST"],
        ),
        Route(
            "/api/documents/{doc_id:str}/translations/{lang:str}/next",
            translate_next,
            methods=["POST"],
        ),
        Route(
            "/api/documents/{doc_id:str}/translations/{lang:str}/retry",
            retry_translation,
            methods=["POST"],
        ),
        Route(
            "/api/documents/{doc_id:str}/sections/{section_id:str}/formula-repairs",
            repair_section_formula,
            methods=["POST"],
        ),
        Route(
            "/api/documents/{doc_id:str}/sections/{section_id:str}/repair-jobs",
            start_section_repair, methods=["POST"],
        ),
        Route(
            "/api/documents/{doc_id:str}/sections/{section_id:str}/repair-jobs/{job_id:str}",
            section_repair_job, methods=["GET"],
        ),
        Route(
            "/api/documents/{doc_id:str}/sections/{section_id:str}/formula-repairs/accepted",
            accepted_section_repair,
            methods=["GET"],
        ),
        Route(
            "/api/documents/{doc_id:str}/sections/{section_id:str}/formula-repairs/accept",
            accept_section_repair,
            methods=["POST"],
        ),
        Route("/api/concepts/{concept:str}", concept, methods=["GET"]),
        Route("/api/assets/{doc_id:str}/{asset_path:path}", asset, methods=["GET"]),
    ]
    origins = allowed_origins or ("http://127.0.0.1:5173", "http://localhost:5173")
    return CORSMiddleware(
        Starlette(
            routes=routes,
            middleware=[Middleware(BaseHTTPMiddleware, dispatch=authorize)],
        ),
        allow_origins=list(origins),
        allow_methods=["GET", "POST", "PUT", "DELETE"],
        allow_headers=["Authorization", "Content-Type", "X-BookGraph-Translation-Action"],
    )


def _section_view(
    workspace: WorkspacePaths, doc_id: str, section_id: str, *, include_blocks: bool = False
) -> dict[str, Any]:
    """Return one section while turning each local asset into a browser URL."""

    view = service.get_section(
        workspace, doc_id, section_id, include_assets=True, include_blocks=include_blocks
    )
    payload = view.model_dump()
    if view.id != section_id:
        payload["redirected_from"] = section_id
    payload["assets"] = [
        {
            **{key: value for key, value in asset.items() if key not in {"path", "link"}},
            "url": f"/api/assets/{view.doc_id}/{asset['link']}",
        }
        for asset in payload["assets"]
    ]
    payload["markdown_path"] = None
    return payload


def _public_view(value: Any) -> Any:
    """Turn Pydantic service views into browser-safe JSON recursively."""

    if hasattr(value, "model_dump"):
        return _public_view(value.model_dump())
    if isinstance(value, list):
        return [_public_view(item) for item in value]
    if isinstance(value, dict):
        public: dict[str, Any] = {}
        for key, item in value.items():
            if key in {"markdown_path", "path", "metadata_path"}:
                public[key] = None
            else:
                public[key] = _public_view(item)
        return public
    return value


def _asset_path(workspace: WorkspacePaths, doc_id: str, asset_path: str) -> tuple[Path, str]:
    try:
        safe_doc_id = validate_slug_id(doc_id, field_name="doc_id")
    except ValueError as exc:
        raise ValueError("invalid document id") from exc
    candidate = Path(asset_path)
    if (
        not asset_path
        or candidate.is_absolute()
        or "\\" in asset_path
        or any(part in {"", ".", ".."} for part in candidate.parts)
    ):
        raise ValueError("invalid asset name")
    suffix = candidate.suffix.lower()
    content_type = _ALLOWED_IMAGE_TYPES.get(suffix)
    if content_type is None:
        raise ValueError("asset type is not allowed")
    parsed_root = workspace.sources_parsed / safe_doc_id
    try:
        root_real = parsed_root.resolve(strict=True)
    except OSError as exc:
        raise ValueError("asset not found") from exc
    for candidate_path in (parsed_root / candidate, parsed_root / "images" / candidate):
        try:
            path = candidate_path.resolve(strict=True)
        except OSError:
            continue
        if path.is_relative_to(root_real) and path.is_file():
            return path, content_type
    raise ValueError("asset not found")


def _translation_lang(value: str) -> str:
    try:
        lang = validate_lang(value)
        if not re.fullmatch(r"[a-z]{2,3}(?:-[a-z0-9]+)*", lang):
            raise ValueError(f"lang is not a supported language tag: {value!r}")
        return lang
    except ValueError as exc:
        raise InvalidIdError(str(exc)) from exc


def _error(response_type: Any, status: int, code: str, message: str) -> Any:
    return response_type({"error": code, "message": message}, status_code=status)
