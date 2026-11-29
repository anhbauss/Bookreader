import { describe, expect, it } from "vitest";
import { sourceBlockRanges } from "./selection-context";

describe("sourceBlockRanges", () => {
  it("maps rendered source in canonical order and omits a section title absent from its body", () => {
    const source = "Alpha\n\nBeta\n\nAlpha";
    const ranges = sourceBlockRanges(source, [
      { id: "b0", type: "title", text: "Alpha", level: 1, code: false },
      { id: "b1", type: "text", text: "Alpha", level: null, code: false },
      { id: "b2", type: "text", text: "Beta", level: null, code: false },
      { id: "b3", type: "text", text: "Alpha", level: null, code: false },
    ]);

    expect(ranges).toEqual([
      { id: "b1", start: 0, end: 5 },
      { id: "b2", start: 7, end: 11 },
      { id: "b3", start: 13, end: 18 },
    ]);
  });
});
