from pathlib import Path

import pytest

from bookgraph.models import CanonicalBlock, MissingTranslationAsset, Section
from bookgraph.translation_assets import check_translation_assets

TABLE = (
    '<table><tr><th>Parameter</th><th>Value</th><th>Unit</th></tr>'
    '<tr><td>Voltage $v$</td><td>1.2</td><td>V</td></tr>'
    '<tr><td colspan="3">Notes: (1) Use $x+y$ for the first case.</td></tr></table>'
)
VI = (
    TABLE.replace("Parameter", "Tham số")
    .replace("Value", "Giá trị")
    .replace("Unit", "Đơn vị")
    .replace("Voltage", "Điện áp")
    .replace("Notes:", "Ghi chú:")
    .replace("Use", "Dùng")
    .replace("for the first case.", "cho trường hợp đầu tiên.")
)


def missing(tmp_path: Path, body: str, source: str = TABLE) -> list[MissingTranslationAsset]:
    p = tmp_path / "parsed"
    p.mkdir()
    (p / "table.png").write_bytes(b"image")
    block = CanonicalBlock(id="b0", type="table", text="", asset_path="table.png", order=0)
    s = Section(
        id="book.section",
        doc_id="book",
        title="Title",
        level=2,
        heading_path=["Title"],
        text=source,
        block_ids=["b0"],
        metadata={"reading_source": "mineru-markdown"},
    )
    return check_translation_assets(
        s, body, blocks={"b0": block}, root=tmp_path, parsed_dir=p, body_dir=tmp_path
    ).missing


def test_translated_headers_and_notes_do_not_require_an_extra_table_image(
    tmp_path: Path,
) -> None:
    assert missing(tmp_path, VI) == []


@pytest.mark.parametrize("unit", ["μH/m", "µF/m", "nH/m", "Ω/m"])
def test_translating_table_labels_cannot_change_prefixed_units(tmp_path: Path, unit: str) -> None:
    source = TABLE.replace("<td>V</td>", f"<td>{unit}</td>")
    assert missing(tmp_path, VI.replace("<td>V</td>", "<td>A</td>"), source)


def test_registry_accepts_translated_table_without_a_duplicate_image(tmp_path: Path) -> None:
    from bookgraph.documents import write_document
    from bookgraph.mcp.translation_tools import get_section_translation, write_section_translation
    from bookgraph.models import Document
    from bookgraph.sections import write_sections
    from bookgraph.workspace import WorkspacePaths

    workspace = WorkspacePaths(tmp_path)
    block = CanonicalBlock(id="b0", type="table", text="", asset_path="table.png", order=0)
    section = Section(
        id="book.section", doc_id="book", title="Title", level=2, heading_path=["Title"],
        text=TABLE, block_ids=[block.id], metadata={"reading_source": "mineru-markdown"},
    )
    parsed = workspace.sources_parsed / "book"
    write_document(Document(doc_id="book", title="Book", blocks=[block]), parsed)
    (parsed / "table.png").write_bytes(b"image")
    write_sections([section], workspace.sources_sections / "book")

    write_section_translation(
        workspace, "book", section.id, "vi", content=VI, includes_assets=True
    )
    view = get_section_translation(workspace, "book", section.id, "vi")
    assert view.status == "fresh" and view.includes_assets is True
    assert view.missing_assets == [] and view.structure_issues == []
    assert view.content == VI


@pytest.mark.parametrize(
    "body",
    [
        VI.replace("1.2", "1.3"),
        VI.replace("$x+y$", "$x-y$"),
        VI.replace("$v$", ""),
        VI.replace('colspan="3"', 'colspan="2"'),
        VI.replace("<td>V</td>", "<td>A</td>"),
        VI.replace("Tham số", ""),
        VI.replace("</tr>", "", 1),
        VI.replace("$x+y$", "x+y"),
    ],
)
def test_table_prose_translation_does_not_hide_changed_data_or_structure(
    tmp_path: Path, body: str,
) -> None:
    assert len(missing(tmp_path, body)) == 1
