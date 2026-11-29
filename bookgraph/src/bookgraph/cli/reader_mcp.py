"""Run the desktop reader's restricted MCP server over loopback HTTP."""

from __future__ import annotations

import os
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Annotated, Any

import typer

from bookgraph.cli._app import app
from bookgraph.workspace import WorkspacePaths

_TOKEN_ENV = "BOOKGRAPH_READER_MCP_TOKEN"


@app.command("serve-reader-mcp")
def serve_reader_mcp(
    workspace_path: Annotated[Path, typer.Argument(help="BookGraph workspace root path.")],
    host: Annotated[
        str, typer.Option("--host", help="Must be the loopback address.")
    ] = "127.0.0.1",
    port: Annotated[int, typer.Option("--port", help="Loopback port to bind.")] = 8001,
    path: Annotated[
        str, typer.Option("--path", help="Streamable HTTP endpoint path.")
    ] = "/mcp",
) -> None:
    """Serve only read-only reader tools via authenticated loopback HTTP."""
    if host != "127.0.0.1":
        raise typer.BadParameter("--host must be 127.0.0.1")
    if not 1 <= port <= 65535:
        raise typer.BadParameter("--port must be between 1 and 65535")
    if not path.startswith("/"):
        raise typer.BadParameter("--path must start with '/'")
    token = os.environ.get(_TOKEN_ENV, "").strip()
    if not token:
        raise typer.BadParameter(f"{_TOKEN_ENV} must be set for reader MCP authentication")
    workspace = workspace_path.expanduser().resolve()
    if not workspace.is_dir():
        raise typer.BadParameter(f"Workspace not found: {workspace}. Run 'bookgraph init' first.")

    try:
        from starlette.middleware import Middleware
        from starlette.middleware.base import BaseHTTPMiddleware
    except ImportError as exc:  # pragma: no cover - requires omitted optional extra
        raise typer.BadParameter(
            "Reader MCP needs the 'http' extra: install bookgraph[http]"
        ) from exc
    try:
        from bookgraph.mcp.reader_server import build_server
    except ModuleNotFoundError as exc:  # pragma: no cover - requires omitted optional extra
        raise typer.BadParameter(
            "Reader MCP needs the 'mcp' extra: install bookgraph[mcp]"
        ) from exc

    class CapabilityAuthMiddleware(BaseHTTPMiddleware):
        async def dispatch(
            self, request: Any, call_next: Callable[[Any], Awaitable[Any]]
        ) -> Any:
            from starlette.responses import JSONResponse

            if request.headers.get("authorization") != f"Bearer {token}":
                return JSONResponse(
                    {"error": "unauthorized", "message": "Authentication is required."},
                    status_code=401,
                )
            return await call_next(request)

    server = build_server(WorkspacePaths(workspace))
    server.run(
        transport="http",
        host=host,
        port=port,
        path=path,
        middleware=[Middleware(CapabilityAuthMiddleware)],
        stateless_http=True,
        allowed_hosts=[host],
    )
