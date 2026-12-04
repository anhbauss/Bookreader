import re
from pathlib import Path

import pytest

from bookgraph.mcp.errors import ReadingServiceError
from bookgraph.models import Section
from bookgraph.translation_chunks import split_translation_chunks, translate_in_chunks
from bookgraph.translation_provider import TranslationProviderConfig
from bookgraph.workspace import WorkspacePaths

CONFIG = TranslationProviderConfig("openai-compatible", "https://example.test", "model", 120)


def section(text: str) -> Section:
    return Section(
        id="book.section", doc_id="book", title="Title", level=2, heading_path=["Title"], text=text
    )


class Provider:
    def __init__(self) -> None:
        self.calls: list[str] = []

    def translate_section(self, source: str, *, target_language: str) -> str:
        self.calls.append(source)
        return source.replace("English", "Vietnamese")

    def translate_title(self, title: str, *, target_language: str) -> str:
        return "Vietnamese title"


def test_dense_formulas_are_bounded_even_in_a_short_paragraph(tmp_path: Path) -> None:
    source = "English " + " then ".join(f"$x_{{{i}}}$" for i in range(30)) + "."
    p = Provider()
    body, _ = translate_in_chunks(WorkspacePaths(tmp_path), section(source), "vi", p, CONFIG)
    assert body == source.replace("English", "Vietnamese")
    assert len(p.calls) > 1
    assert all(len(re.findall(r"BOOKGRAPH_KEEP_\w+_TOKEN", c)) <= 8 for c in p.calls)


def test_standalone_math_code_and_image_are_never_sent_to_provider(tmp_path: Path) -> None:
    source = (
        "English first.\n\n$$\nx=y\n$$\n\n![English](images/a.png)\n\n"
        "```py\nprint(1)\n```\n\nEnglish last."
    )
    p = Provider()
    body, _ = translate_in_chunks(WorkspacePaths(tmp_path), section(source), "vi", p, CONFIG)
    assert "![English](images/a.png)" in body
    assert "$$\nx=y\n$$" in body and "print(1)" in body
    assert len(p.calls) == 2
    assert all("_TOKEN" not in c for c in p.calls)


def test_valid_subrequests_survive_a_later_network_failure(tmp_path: Path) -> None:
    class Interrupted(Provider):
        def translate_section(self, source: str, *, target_language: str) -> str:
            if self.calls:
                raise ReadingServiceError("Request timed out.")
            return super().translate_section(source, target_language=target_language)

    source = "\n\n".join("English paragraph " + str(i) + ": " + "word " * 90 for i in range(9))
    p = Interrupted()
    w = WorkspacePaths(tmp_path)
    with pytest.raises(ReadingServiceError, match="timed out"):
        translate_in_chunks(w, section(source), "vi", p, CONFIG)
    assert not list(tmp_path.rglob("part-*.json"))
    assert list(tmp_path.rglob("translation.json"))
    resumed = Provider()
    body, _ = translate_in_chunks(w, section(source), "vi", resumed, CONFIG)
    assert p.calls[0] not in resumed.calls
    assert body == source.replace("English", "Vietnamese")


def test_repeated_invalid_responses_keep_splitting_until_small_enough(tmp_path: Path) -> None:
    class SizeLimited(Provider):
        def translate_section(self, source: str, *, target_language: str) -> str:
            self.calls.append(source)
            if len(source) > 400:
                return "Incomplete output"
            return source.replace("English", "Vietnamese")

    source = "English " + "word " * 200 + "$x$."
    p = SizeLimited()
    body, _ = translate_in_chunks(WorkspacePaths(tmp_path), section(source), "vi", p, CONFIG)
    assert body == source.replace("English", "Vietnamese")
    assert len([c for c in p.calls if len(c) > 400]) >= 6
    assert any(len(c) <= 400 for c in p.calls)


def test_marker_budget_does_not_split_a_table_or_formula() -> None:
    table = "| English | Value |\n|---|---|\n" + "| English | $x$ |\n" * 20
    parts = split_translation_chunks(table, max_chars=100, max_protected=2)
    assert parts == [table]


def test_figure_with_caption_keeps_image_locally_and_translates_the_caption(tmp_path: Path) -> None:
    source = "English intro.\n\n![English](images/a.png)  \nEnglish figure caption."
    provider = Provider()
    body, _ = translate_in_chunks(
        WorkspacePaths(tmp_path), section(source), "vi", provider, CONFIG
    )
    assert body == source.replace("English intro", "Vietnamese intro").replace(
        "English figure", "Vietnamese figure"
    )
    assert all("_TOKEN" not in call for call in provider.calls)


def test_corrupt_outer_checkpoint_is_rebuilt_from_valid_request_cache(tmp_path: Path) -> None:
    import json

    workspace = WorkspacePaths(tmp_path)
    source = "English text."
    translate_in_chunks(workspace, section(source), "vi", Provider(), CONFIG)
    checkpoint = next(tmp_path.rglob("part-*.json"))
    data = json.loads(checkpoint.read_text())
    data["translation"] = "Damaged body"
    checkpoint.write_text(json.dumps(data))
    provider = Provider()
    body, _ = translate_in_chunks(workspace, section(source), "vi", provider, CONFIG)
    assert body == "Vietnamese text."
    assert not provider.calls
    assert json.loads(checkpoint.read_text())["translation"] == body
