import { describe, expect, it } from "vitest";
import { normalizeMathSource } from "./math-source";

describe("normalizeMathSource", () => {
  it("preserves literal set delimiters while repairing staged command arguments", () => {
    expect(normalizeMathSource(String.raw`\{x\}`)).toBe(String.raw`\{x\}`);
    expect(normalizeMathSource(String.raw`\mathcal \{N\}`)).toBe(String.raw`\mathcal {N}`);
    expect(normalizeMathSource(String.raw`\frac \{1\}\{N\}`)).toBe(String.raw`\frac {1}{N}`);
  });
});
