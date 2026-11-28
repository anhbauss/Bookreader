"""Restricted FastMCP server for read-only BookGraph browsing.

The tools here are deliberately separate from :mod:`bookgraph.mcp.server`, whose
larger surface includes mutations. Each wrapper is bound to one workspace and
only translates service-layer errors for MCP clients.
"""

from __future__ import annotations

from fastmcp import FastMCP
from fastmcp.exceptions import ToolError

from bookgraph.mcp import service
from bookgraph.mcp.service import (
    ConceptView,
    DocumentList,
    Outline,
    ReadingServiceError,
    RelatedSections,
    SearchResult,
    SectionContext,
    SectionTree,
    SectionView,
)
from bookgraph.workspace import WorkspacePaths

READER_SERVER_INSTRUCTIONS = """\
BookGraph reader tools provide read-only access to segmented documents and their
concept graph. They cannot create plans, record progress, annotations, or
translations.
"""


def build_server(workspace: WorkspacePaths) -> FastMCP:
    """Build a read-only FastMCP server bound to ``workspace``."""

    mcp: FastMCP = FastMCP("bookgraph-reader", instructions=READER_SERVER_INSTRUCTIONS)

    @mcp.tool
    def get_section(
        doc_id: str, section_id: str, include_assets: bool = True, include_blocks: bool = False
    ) -> SectionView:
        """Return one section's full reading content by document and section id."""
        try:
            return service.get_section(
                workspace, doc_id, section_id, include_assets, include_blocks
            )
        except ReadingServiceError as exc:
            raise ToolError(str(exc)) from exc

    @mcp.tool
    def search(query: str, doc_id: str | None = None, limit: int = 10) -> SearchResult:
        """Search segmented sections by term frequency in title and text."""
        try:
            return service.search_sections(workspace, query, doc_id, limit)
        except ReadingServiceError as exc:
            raise ToolError(str(exc)) from exc

    @mcp.tool
    def get_outline(
        doc_id: str, root_id: str | None = None, max_depth: int | None = None
    ) -> Outline:
        """Return a document's section outline in reading order."""
        try:
            return service.get_outline(workspace, doc_id, root_id, max_depth)
        except ReadingServiceError as exc:
            raise ToolError(str(exc)) from exc

    @mcp.tool
    def get_section_tree(
        doc_id: str,
        section_id: str,
        include_siblings: bool = True,
        include_children: bool = True,
        sibling_window: int | None = 10,
    ) -> SectionTree:
        """Return a small outline around a section."""
        try:
            return service.get_section_tree(
                workspace, doc_id, section_id, include_siblings, include_children, sibling_window
            )
        except ReadingServiceError as exc:
            raise ToolError(str(exc)) from exc

    @mcp.tool
    def get_related(doc_id: str, section_id: str) -> RelatedSections:
        """Return a section's structural neighbours."""
        try:
            return service.get_related(workspace, doc_id, section_id)
        except ReadingServiceError as exc:
            raise ToolError(str(exc)) from exc

    @mcp.tool
    def get_context(
        doc_id: str, section_id: str, include_assets: bool = True
    ) -> SectionContext:
        """Return a section's content, graph neighbourhood, and concepts."""
        try:
            return service.get_context(workspace, doc_id, section_id, include_assets)
        except ReadingServiceError as exc:
            raise ToolError(str(exc)) from exc

    @mcp.tool
    def get_concept(concept: str, include_annotations: bool = False) -> ConceptView:
        """Return a concept and its cross-document backlink mentions."""
        try:
            return service.get_concept(workspace, concept, include_annotations)
        except ReadingServiceError as exc:
            raise ToolError(str(exc)) from exc


    @mcp.tool
    def list_documents() -> DocumentList:
        """List the workspace's segmented documents."""
        try:
            return service.list_documents(workspace)
        except ReadingServiceError as exc:
            raise ToolError(str(exc)) from exc

    return mcp
