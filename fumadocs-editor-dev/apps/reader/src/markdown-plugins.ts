import type { Element, Root as HtmlRoot, Text as HtmlText } from "hast";
import type { Root, RootContent, Text, PhrasingContent } from "mdast";
import type { Position } from "unist";
import { visit, SKIP } from "unist-util-visit";
import { extractEquationTag, normalizeMathSource } from "./math-source";
import { defaultSchema } from "rehype-sanitize";
import { blockIdForPosition, type SourceBlockRange } from "./selection-context";

export interface SourceRange { start: number; end: number }

function legacyMath(value: string): string {
  const { expression, equationTag } = extractEquationTag(value.replace(/\\\\(?=[A-Za-z{}])/g, "\\"));
  return normalizeMathSource(expression.replace(/\\([{}])/g, "$1")) + (equationTag ? `\\tag{${equationTag}}` : "");
}

const RAW_MATH_COMMAND = /\\(?:frac|dfrac|tfrac|sqrt|sum|prod|int|iint|iiint|oint|lim|exp|ln|log|sin|cos|tan|cot|sec|csc|left|right|begin|end|text|mathrm|mathbf|mathbb|mathcal|mathit|operatorname|boldsymbol|pmb|stackrel|underset|overset|arg|max|min|widehat|widetilde|hat|bar|overline|alpha|beta|gamma|delta|epsilon|theta|lambda|mu|pi|sigma|omega|phi|Omega|Sigma|Phi|leq|leqslant|geq|geqslant|ne|neq|approx|equiv|in|notin|subset|subseteq|cup|cap|to|rightarrow|leftarrow|longleftrightarrow|tag)\b/;

function rawMath(value: string): boolean {
  // Compatibility for older canonical sections that lost their math delimiters.
  // Require TeX commands, not merely an equals sign in a prose sentence.
  // Bare OCR math is a compatibility heuristic, not permission to typeset prose.
  // A short Vietnamese opening ("Có", "Vì", …) bypassed the old first-word check
  // and sent entire paragraphs through MathJax whenever they contained \frac.
  const outsideCommands = value
    .replace(/\\(?:begin|end)\{[A-Za-z]+\}/g, "")
    .replace(/\\(?:text|textrm|textsf|textnormal|mathrm|mathbf|mathbb|mathcal|mathit|operatorname)\s*\{[^{}]*\}/g, "")
    .replace(/\\[A-Za-z]+/g, "");
  if (/\p{L}{3,}/u.test(outsideCommands) || Array.from(outsideCommands).some(
    (character) => character.codePointAt(0)! > 127 && /\p{Script=Latin}/u.test(character),
  )) return false;
  if (/^\p{L}{3,}(?:\s|:)/u.test(value.trimStart()) || value.includes("\\(")) return false;
  return /\\[a-zA-Z]+/.test(value) && !value.includes("$") &&
    (RAW_MATH_COMMAND.test(value) || /[_^]\s*\\?\{/.test(value)) &&
    !/[.!?]\s+\p{L}{3,}/u.test(value);
}

function mathNode(value: string, display: boolean, position?: Position): RootContent & PhrasingContent {
  return {
    type: "inlineMath", value, position,
    data: {
      hName: "code",
      hProperties: { className: ["language-math", display ? "math-display" : "math-inline"] },
      hChildren: [{ type: "text", value }],
    },
  };
}

/** Add MinerU compatibility on parsed nodes, leaving code and existing math alone.
 * No whole-document regex rewriting: source positions always refer to the input. */
export function remarkMineru({ onRanges }: { onRanges: (ranges: SourceRange[]) => void }) {
  return (tree: Root, file: { value: unknown }) => {
    const source = String(file.value);
    onRanges(tree.children.flatMap((node) => {
      const start = node.position?.start?.offset, end = node.position?.end?.offset;
      return start === undefined || end === undefined ? [] : [{ start, end }];
    }));
    visit(tree, (node, index, parent) => {
      if (node.type === "code" || node.type === "inlineCode" || node.type === "math" || node.type === "inlineMath") return SKIP;
      if (node.type === "paragraph" && parent && index !== undefined) {
        const start = node.position?.start?.offset, end = node.position?.end?.offset;
        if (start === undefined || end === undefined) return;
        const raw = source.slice(start, end).trim();
        const bracket = /^\\\[([\s\S]*)\\\]$/.exec(raw);
        // Some agent replies use [ ... ] for a display equation. Restrict the
        // fallback to one parsed paragraph, never rewrite the document or code.
        const plainBracket = /^\[([^\n]+)\]$/.exec(raw);
        const bracketMath = bracket?.[1] ?? (plainBracket && rawMath(plainBracket[1]) ? plainBracket[1] : undefined);
        if (bracketMath !== undefined || (node.children.every((child) => child.type === "text" || child.type === "emphasis" || child.type === "strong") && rawMath(raw))) {
          parent.children[index] = mathNode(bracketMath ?? legacyMath(raw), true, node.position);
          return SKIP;
        }
      }
      if (node.type !== "text" || !parent || index === undefined) return;
      const start = node.position?.start?.offset, end = node.position?.end?.offset;
      if (start === undefined || end === undefined) return;
      const raw = source.slice(start, end);
      // Alternate TeX delimiters and complete environments outside $...$.
      const pattern = /\\\(([\s\S]*?)\\\)|\\\[([\s\S]*?)\\\]|\\begin\{(array|aligned|alignedat|cases|matrix|pmatrix|bmatrix|vmatrix|Vmatrix)\}[\s\S]*?\\end\{\3\}(?:\s*\\tag\{[^{}\n]*\})?/g;
      const matches = [...raw.matchAll(pattern)];
      if (!matches.length) {
        if (parent.type === "tableCell" && rawMath(raw)) parent.children[index] = mathNode(legacyMath(raw), false, node.position);
        return;
      }
      const pieces: PhrasingContent[] = [];
      let cursor = 0;
      for (const match of matches) {
        if (match.index! > cursor) pieces.push({ type: "text", value: raw.slice(cursor, match.index) });
        const offset = start + match.index!;
        const point = (value: number) => {
          const lines = source.slice(0, value).split("\n");
          return { line: lines.length, column: lines.at(-1)!.length + 1, offset: value };
        };
        pieces.push(mathNode(match[1] ?? match[2] ?? match[0], match[1] === undefined, {
          start: point(offset), end: point(offset + match[0].length),
        }));
        cursor = match.index! + match[0].length;
      }
      if (cursor < raw.length) pieces.push({ type: "text", value: raw.slice(cursor) });
      parent.children.splice(index, 1, ...pieces as Text[]);
      return index + pieces.length;
    });
  };
}

function htmlMath(value: string, display: boolean, position?: Position): Element {
  return { type: "element", tagName: "code", properties: {
    className: ["language-math", display ? "math-display" : "math-inline"],
  }, children: [{ type: "text", value }], position };
}

/** HTML table cells are opaque to remark. Parse math in their text after rehype-raw,
 * preserving the table itself (rowspan, colspan, headers, sub/sup and emphasis). */
export function rehypeMineru({ source }: { source: string }) {
  return (tree: HtmlRoot) => {
    const htmlTables: SourceRange[] = [];
    visit(tree, "element", (node) => {
      const start = node.position?.start?.offset, end = node.position?.end?.offset;
      if (node.tagName === "table" && start !== undefined && end !== undefined && source.slice(start, start + 6).toLowerCase() === "<table") {
        htmlTables.push({ start, end });
      }
    });
    visit(tree, "element", (node, index, parent) => {
      if (node.tagName === "pre") {
        for (const child of node.children) {
          if (child.type === "element" && child.properties.className?.toString().includes("math-display")) child.position ??= node.position;
        }
        return SKIP;
      }
      if (["code", "script", "style", "textarea"].includes(node.tagName)) return SKIP;
      if (node.tagName === "eq" && parent && index !== undefined) {
        parent.children[index] = htmlMath(node.children.filter((child): child is HtmlText => child.type === "text").map((child) => child.value).join(""), false, node.position);
        return SKIP;
      }
      // Only text belonging to raw HTML needs this pass; ordinary Markdown math
      // has already become code nodes and is excluded above.
      const children: Element["children"] = [];
      for (const child of node.children) {
        // rehype-raw can give generated text a position with missing endpoints.
        // Preserve that text without inventing offsets into the original source.
        if (child.type !== "text" || !htmlTables.some((range) => (child.position?.start?.offset ?? -1) >= range.start && (child.position?.end?.offset ?? Infinity) <= range.end)) {
          children.push(child); continue;
        }
        const pattern = /(?<!\\)\$\$([\s\S]*?)\$\$|(?<!\\)\$([^$\n]+)\$|\\\(([\s\S]*?)\\\)|\\\[([\s\S]*?)\\\]/g;
        let cursor = 0;
        for (const match of child.value.matchAll(pattern)) {
          if (match.index! > cursor) children.push({ type: "text", value: child.value.slice(cursor, match.index) });
          children.push(htmlMath(match[1] ?? match[2] ?? match[3] ?? match[4], match[1] !== undefined || match[4] !== undefined, child.position));
          cursor = match.index! + match[0].length;
        }
        if (cursor) {
          if (cursor < child.value.length) children.push({ type: "text", value: child.value.slice(cursor) });
        } else children.push(child);
      }
      node.children = children;
    });
  };
}

/** Attach canonical BookGraph block ids to rendered root blocks for selection capture. */
export function rehypeBlockIds({ ranges }: { ranges: SourceBlockRange[] }) {
  return (tree: HtmlRoot) => {
    for (const node of tree.children) {
      if (node.type !== "element") continue;
      const blockId = blockIdForPosition(node.position, ranges);
      if (blockId) node.properties["data-block-id"] = blockId;
    }
  };
}

// Sanitize book HTML before our trusted React math components generate markup.
export const readerHtmlSchema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    code: [["className", /^language-./, "math-inline", "math-display"]],
    td: [...(defaultSchema.attributes?.td ?? []), "rowSpan", "colSpan"],
    th: [...(defaultSchema.attributes?.th ?? []), "rowSpan", "colSpan", "scope"],
  },
};
