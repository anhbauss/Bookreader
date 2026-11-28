from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

pytest.importorskip("fastmcp", reason="requires the optional 'mcp' extra")

from bookgraph.mcp.reader_server import build_server  # noqa: E402
from bookgraph.models import Section  # noqa: E402
from bookgraph.sections import write_sections  # noqa: E402
from bookgraph.workspace import WorkspacePaths  # noqa: E402


def _workspace(tmp_path: Path) -> WorkspacePaths:
    workspace = WorkspacePaths(tmp_path)
    write_sections(
        [
            Section(
                id="deep-work.a",
                doc_id="deep-work",
                title="Alpha",
                level=1,
                heading_path=["Alpha"],
                text="hello world",
            )
        ],
        workspace.sources_sections / "deep-work",
    )
    return workspace


def test_build_server_registers_only_reader_tools(tmp_path: Path) -> None:
    server = build_server(_workspace(tmp_path))

    tools = asyncio.run(server.list_tools())

    assert server.name == "bookgraph-reader"
    assert sorted(tool.name for tool in tools) == [
        "get_concept",
        "get_context",
        "get_outline",
        "get_related",
        "get_section",
        "get_section_tree",
        "list_documents",
        "search",
    ]


def test_get_section_tool_returns_section_content(tmp_path: Path) -> None:
    server = build_server(_workspace(tmp_path))

    result = asyncio.run(
        server.call_tool("get_section", {"doc_id": "deep-work", "section_id": "deep-work.a"})
    )

    payload = result.structured_content
    assert payload["id"] == "deep-work.a"
    assert payload["text"] == "hello world"
