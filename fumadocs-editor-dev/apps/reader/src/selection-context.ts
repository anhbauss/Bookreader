import type { Position } from "unist";
import type { ReaderSourceBlock } from "./types";

export interface SourceBlockRange {
  id: string;
  start: number;
  end: number;
}

export interface ReaderSelection {
  startBlockId: string;
  endBlockId: string;
  startOffset: number;
  endOffset: number;
  text: string;
}

export function sourceBlockRanges(source: string, blocks: ReaderSourceBlock[]): SourceBlockRange[] {
  const ranges: SourceBlockRange[] = [];
  let cursor = 0;
  for (const block of blocks) {
    if (block.type === "title" || !block.text) continue;
    const start = source.indexOf(block.text, cursor);
    if (start === -1) continue;
    ranges.push({ id: block.id, start, end: start + block.text.length });
    cursor = start + block.text.length;
  }
  return ranges;
}

export function blockIdForPosition(position: Position | undefined, ranges: SourceBlockRange[]): string | null {
  const start = position?.start?.offset;
  const end = position?.end?.offset;
  if (start === undefined || end === undefined) return null;
  return ranges.find((range) => start >= range.start && end <= range.end)?.id ?? null;
}

export function selectionFromDom(root: HTMLElement | null, selection: Selection | null): ReaderSelection | null {
  if (!root || !selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
  const start = blockElement(range.startContainer, root);
  const end = blockElement(range.endContainer, root);
  const text = selection.toString().trim();
  if (!start || !end || !text) return null;
  return {
    startBlockId: start.dataset.blockId!,
    endBlockId: end.dataset.blockId!,
    startOffset: offsetInBlock(range.startContainer, range.startOffset, start),
    endOffset: offsetInBlock(range.endContainer, range.endOffset, end),
    text,
  };
}

function blockElement(node: Node, root: HTMLElement): HTMLElement | null {
  const element = node.nodeType === Node.ELEMENT_NODE ? node as HTMLElement : node.parentElement;
  const block = element?.closest<HTMLElement>("[data-block-id]") ?? null;
  return block && root.contains(block) ? block : null;
}

function offsetInBlock(node: Node, offset: number, block: HTMLElement): number {
  const range = document.createRange();
  range.selectNodeContents(block);
  range.setEnd(node, offset);
  return range.toString().length;
}
