"""Launch the desktop reader's authenticated OMP ACP bridge."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Annotated, Any, cast

import typer

from bookgraph.cli._app import app
from bookgraph.reader_bridge import BridgeError, ReaderBridge, create_app

_TOKEN_ENV = "BOOKGRAPH_READER_BRIDGE_TOKEN"


@app.command("serve-reader-bridge")
def serve_reader_bridge(
    workspace_path: Annotated[Path, typer.Argument(help="BookGraph workspace root path.")],
    host: Annotated[
        str, typer.Option("--host", help="Must be the loopback address.")
    ] = "127.0.0.1",
    port: Annotated[int, typer.Option("--port", help="Loopback port to bind.")] = 8002,
) -> None:
    """Serve the AG-UI bridge to one desktop-owned local reader."""
    if host != "127.0.0.1":
        raise typer.BadParameter("--host must be 127.0.0.1")
    if not 1 <= port <= 65535:
        raise typer.BadParameter("--port must be between 1 and 65535")
    token = os.environ.get(_TOKEN_ENV, "").strip()
    if not token:
        raise typer.BadParameter(f"{_TOKEN_ENV} must be set for bridge authentication")
    workspace = workspace_path.expanduser().resolve()
    if not workspace.is_dir():
        raise typer.BadParameter(f"Workspace not found: {workspace}. Run 'bookgraph init' first.")
    try:
        import uvicorn
    except ImportError as exc:  # pragma: no cover - requires omitted optional extra
        raise typer.BadParameter(
            "Reader bridge needs the 'http' extra: install bookgraph[http]"
        ) from exc
    try:
        bridge = ReaderBridge.from_environment(workspace, token)
    except BridgeError as exc:
        raise typer.BadParameter(str(exc)) from exc
    uvicorn.run(cast(Any, create_app(bridge)), host=host, port=port)
