"""Restricted FastMCP server for read-only BookGraph browsing.

The tools here are deliberately separate from :mod:`bookgraph.mcp.server`, whose
larger surface includes mutations. Each wrapper is bound to one workspace and
only translates service-layer errors for MCP clients.
"""

from __future__ import annotations

from typing import Annotated

from fastmcp import FastMCP
from fastmcp.exceptions import ToolError
from pydantic import Field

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

_MAX_READER_SECTION_CHARS = 12_000


class ReaderSectionView(SectionView):
    """A bounded page of a section returned to the interactive Reader agent."""

    text_truncated: bool = False
    text_start_char: int = 0
    text_end_char: int = 0
    text_total_chars: int = 0


class ReaderSectionContext(SectionContext):
    """Reader context whose embedded section is safe for an ACP tool result."""

    section: ReaderSectionView


def _reader_section(
    section: SectionView, start_char: int, max_chars: int
) -> ReaderSectionView:
    """Make one bounded section page without hiding its original extent."""
    end_char = min(len(section.text), start_char + max_chars)
    payload = section.model_dump()
    payload.update(
        text=section.text[start_char:end_char],
        text_truncated=end_char < len(section.text),
        text_start_char=start_char,
        text_end_char=end_char,
        text_total_chars=len(section.text),
    )
    return ReaderSectionView(**payload)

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
        doc_id: str,
        section_id: str,
        start_char: Annotated[int, Field(ge=0)] = 0,
        max_chars: Annotated[
            int, Field(ge=1, le=_MAX_READER_SECTION_CHARS)
        ] = _MAX_READER_SECTION_CHARS,
        include_assets: bool = False,
    ) -> ReaderSectionView:
        """Return a bounded section page; use ``text_end_char`` as the next offset."""
        try:
            section = service.get_section(workspace, doc_id, section_id, include_assets)
            return _reader_section(section, start_char, max_chars)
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
        doc_id: str,
        section_id: str,
        start_char: Annotated[int, Field(ge=0)] = 0,
        max_chars: Annotated[
            int, Field(ge=1, le=_MAX_READER_SECTION_CHARS)
        ] = _MAX_READER_SECTION_CHARS,
        include_assets: bool = False,
    ) -> ReaderSectionContext:
        """Return a bounded section page with related sections and concepts."""
        try:
            context = service.get_context(workspace, doc_id, section_id, include_assets)
            return ReaderSectionContext(
                **context.model_dump(exclude={"section"}),
                section=_reader_section(context.section, start_char, max_chars),
            )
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
