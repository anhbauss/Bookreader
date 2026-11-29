import { expect, it } from "vitest";
import type { Root } from "hast";
import type { Position } from "unist";
import { rehypeMineru } from "./markdown-plugins";
import { blockIdForPosition } from "./selection-context";

it("preserves generated nodes whose source position has no start or end point", () => {
  const generated = { start: undefined, end: undefined } as unknown as Position;
  const tree: Root = { type: "root", children: [{
    type: "element", tagName: "table", properties: {},
    position: { start: { line: 1, column: 1, offset: 0 }, end: { line: 1, column: 40, offset: 39 } },
    children: [{ type: "element", tagName: "td", properties: {}, children: [
      { type: "text", value: "Generated text", position: generated },
    ] }],
  }] };
  expect(() => rehypeMineru({ source: "<table><td>Generated text</td></table>" })(tree)).not.toThrow();
  expect(JSON.stringify(tree)).toContain("Generated text");
});

it("does not assign a canonical source block to incomplete positions", () => {
  const generated = { end: { line: 1, column: 3, offset: 2 } } as Position;
  expect(blockIdForPosition(generated, [{ id: "source", start: 0, end: 3 }])).toBeNull();
});
