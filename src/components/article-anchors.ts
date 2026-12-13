import type { Note, SnippetKind } from "../lib/store/types";

export function textWithoutControls(element: Element): string {
  const clone = element.cloneNode(true) as Element;
  clone.querySelectorAll("button").forEach((button) => button.remove());
  return (clone.textContent ?? "").replace(/\s+/g, " ").trim();
}

export function normalizeQuoteText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export type TextPoint = { node: Text; offset: number };
export type TextNodeIndex = { node: Text; offsets: number[]; start: number };
export type IndexedBlockText = { text: string; positions: TextPoint[]; nodes: TextNodeIndex[]; byNode: Map<Text, TextNodeIndex> };
export type TextSlice = { node: Text; start: number; end: number };

export function indexBlockText(element: Element): IndexedBlockText {
  const positions: TextPoint[] = [];
  const nodes: TextNodeIndex[] = [];
  let text = "";
  let lastWasSpace = true;
  const walker = element.ownerDocument.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const textNode = node as Text;
      if (!textNode.data) return NodeFilter.FILTER_REJECT;
      const parent = textNode.parentElement;
      if (!parent || parent.closest("button, script, style, .block-anchor-action")) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    const node = current as Text;
    const offsets = [text.length];
    for (let offset = 0; offset < node.data.length; offset += 1) {
      const char = node.data.charAt(offset);
      if (/\s/.test(char)) {
        if (!lastWasSpace) {
          text += " ";
          positions.push({ node, offset });
          lastWasSpace = true;
        }
      } else {
        text += char;
        positions.push({ node, offset });
        lastWasSpace = false;
      }
      offsets.push(text.length);
    }
    nodes.push({ node, offsets, start: offsets[0] ?? 0 });
  }
  if (text.endsWith(" ")) {
    text = text.slice(0, -1);
    positions.pop();
  }
  return { text, positions, nodes, byNode: new Map(nodes.map((entry) => [entry.node, entry])) };
}

export function indexedBoundary(indexed: IndexedBlockText, container: Node, offset: number): number {
  const limit = indexed.text.length;
  const clamp = (value: number) => Math.min(value, limit);
  if (container instanceof Text) {
    const entry = indexed.byNode.get(container);
    if (entry) return clamp(entry.offsets[Math.max(0, Math.min(offset, entry.offsets.length - 1))] ?? limit);
  }
  if (!(container instanceof Element)) return 0;
  if (offset < container.childNodes.length) {
    const reference = container.childNodes[offset];
    if (reference) {
      for (const entry of indexed.nodes) {
        if (reference === entry.node || reference.contains(entry.node) || (reference.compareDocumentPosition(entry.node) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) {
          return clamp(entry.start);
        }
      }
    }
    return limit;
  }
  for (const entry of indexed.nodes) {
    if (container.contains(entry.node)) continue;
    if ((container.compareDocumentPosition(entry.node) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) return clamp(entry.start);
  }
  return limit;
}

export function quoteIndexInText(text: string, exact: string, prefix: string | null, suffix: string | null): number {
  const quote = normalizeQuoteText(exact);
  if (!quote) return -1;
  const indices: number[] = [];
  for (let from = 0; from <= text.length - quote.length;) {
    const index = text.indexOf(quote, from);
    if (index < 0) break;
    indices.push(index);
    from = index + 1;
  }
  if (indices.length === 0) return -1;
  const contextPrefix = (prefix ?? "").replace(/\s+/g, " ");
  const contextSuffix = (suffix ?? "").replace(/\s+/g, " ");
  const contextual = indices.find((index) => (
    (!contextPrefix || text.slice(Math.max(0, index - 32), index).endsWith(contextPrefix.slice(-32))) &&
    (!contextSuffix || text.slice(index + quote.length, index + quote.length + 32).startsWith(contextSuffix.slice(0, 32)))
  ));
  if (contextual !== undefined) return contextual;
  return contextPrefix || contextSuffix ? -1 : indices[0] ?? -1;
}

export function quoteRangeInBlock(block: Element, note: Note): { indexed: IndexedBlockText; index: number; quote: string } {
  const indexed = indexBlockText(block);
  const quote = normalizeQuoteText(note.quoteExact ?? note.quoteRaw ?? "");
  return { indexed, index: quoteIndexInText(indexed.text, quote, note.quotePrefix, note.quoteSuffix), quote };
}

export function slicesForQuote(indexed: IndexedBlockText, start: number, end: number): TextSlice[] {
  const slices: TextSlice[] = [];
  for (let position = start; position < end; position += 1) {
    const point = indexed.positions[position];
    if (!point) continue;
    const previous = slices[slices.length - 1];
    if (previous?.node === point.node && /^\s*$/.test(point.node.data.slice(previous.end, point.offset))) {
      previous.end = point.offset + 1;
    } else {
      slices.push({ node: point.node, start: point.offset, end: point.offset + 1 });
    }
  }
  return slices;
}

export function unwrapNoteHighlights(root: HTMLElement) {
  for (const mark of root.querySelectorAll("mark.note-highlight")) {
    const parent = mark.parentNode;
    if (!parent) continue;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    parent.removeChild(mark);
  }
  root.normalize();
}

function noteExcerpt(note: Note): string {
  return note.body.replace(/\s+/g, " ").trim().slice(0, 40) || note.id;
}

export function highlightNoteInBlock(block: Element, note: Note, open: (trigger: HTMLElement) => void): boolean {
  const { indexed, index, quote } = quoteRangeInBlock(block, note);
  if (!quote || index < 0) return false;
  const slices = slicesForQuote(indexed, index, index + quote.length);
  const marks: Array<HTMLElement | undefined> = [];
  for (let sliceIndex = slices.length - 1; sliceIndex >= 0; sliceIndex -= 1) {
    const slice = slices[sliceIndex];
    if (!slice) continue;
    if (!slice.node.parentNode) continue;
    if (slice.end < slice.node.data.length) slice.node.splitText(slice.end);
    const target = slice.start > 0 ? slice.node.splitText(slice.start) : slice.node;
    const mark = block.ownerDocument.createElement("mark");
    target.parentNode?.replaceChild(mark, target);
    mark.appendChild(target);
    marks[sliceIndex] = mark;
  }
  const created = marks.filter((mark): mark is HTMLElement => Boolean(mark));
  const excerpt = noteExcerpt(note);
  for (const [markIndex, mark] of created.entries()) {
    mark.className = `note-highlight ${note.kind}`;
    mark.dataset.noteId = note.id;
    mark.dataset.noteKind = note.kind;
    mark.setAttribute("role", "button");
    mark.tabIndex = markIndex === 0 ? 0 : -1;
    mark.title = note.body.replace(/\s+/g, " ").trim().slice(0, 120);
    mark.setAttribute("aria-label", `打开${note.kind === "question" ? "问题" : "笔记"}：${excerpt}`);
    const activate = (event: Event) => {
      event.preventDefault();
      event.stopPropagation();
      const trigger = event.currentTarget;
      open(trigger instanceof HTMLElement ? trigger : mark);
    };
    mark.addEventListener("click", activate);
    mark.addEventListener("keydown", (event) => {
      const key = (event as KeyboardEvent).key;
      if (key === "Enter" || key === " ") activate(event);
    });
  }
  return created.length > 0;
}


export type SelectionAnchor = {
  blockId?: string;
  quoteExact?: string;
  quotePrefix?: string;
  quoteSuffix?: string;
  quoteRaw?: string;
  snippetKind?: SnippetKind;
  snippetLanguage?: string;
  blockIndex?: number;
  text?: string;
};

export type AnchorState = "anchored" | "detached" | "free";
export type NoteAnchor = {
  state: AnchorState;
  block: Element | null;
  blockIndex: number | null;
  quoteOffset: number | null;
  uniqueCandidate: boolean;
};

export function nearestSelectionBlock(node: Node | null): Element | null {
  const element = node instanceof Element ? node : node?.parentElement;
  if (!element) return null;
  const block = element.closest("[data-block-id]");
  if (block) return block;
  const cell = element.closest("td, th");
  if (cell) return cell.closest("table");
  return element.closest("pre, table");
}

function elementFor(node: Node | null): Element | null {
  return node instanceof Element ? node : node?.parentElement ?? null;
}

function blockIndexOf(root: HTMLElement, block: Element | null): number | undefined {
  if (!block) return undefined;
  const blocks = [...root.querySelectorAll("[data-block-id]")];
  const index = blocks.indexOf(block);
  return index >= 0 ? index : undefined;
}

function snippetKindFor(block: Element | null): SnippetKind {
  if (!block) return "paragraph";
  if (block.matches("h1, h2, h3, h4, h5, h6")) return "heading";
  if (block.matches("blockquote")) return "quote";
  if (block.matches("li")) return "list-item";
  if (block.matches("table")) return "table";
  if (block.matches("pre") || block.querySelector("pre")) return "code";
  return "paragraph";
}

function codeLanguage(pre: Element | null): string | undefined {
  if (!pre) return undefined;
  const code = pre.querySelector("code");
  const match = code?.className.match(/\blanguage-([a-z0-9_+-]+)\b/i)?.[1] ?? pre.getAttribute("data-lang") ?? undefined;
  return match && /^[a-z0-9_+-]+$/i.test(match) ? match.toLowerCase() : undefined;
}

/** Capture a selection without losing code newlines or claiming cross-block text as one block anchor. */
export function captureSelectionAnchor(root: HTMLElement, selection: Selection): SelectionAnchor | null {
  if (selection.isCollapsed || selection.rangeCount === 0 || !selection.anchorNode || !selection.focusNode) return null;
  if (!root.contains(selection.anchorNode) || !root.contains(selection.focusNode)) return null;
  const range = selection.getRangeAt(0);
  const raw = range.toString();
  const text = normalizeQuoteText(raw);
  if (!text) return null;
  const startElement = elementFor(range.startContainer);
  const endElement = elementFor(range.endContainer);
  const startPre = startElement?.closest("pre") ?? null;
  const endPre = endElement?.closest("pre") ?? null;
  const startBlock = nearestSelectionBlock(range.startContainer);
  const endBlock = nearestSelectionBlock(range.endContainer);
  const sameCode = Boolean(startPre && startPre === endPre);
  const block = sameCode ? startPre : startBlock && startBlock === endBlock ? startBlock : null;
  const quoteRaw = sameCode ? raw.slice(0, 20000) : raw.trim().slice(0, 20000);
  let quoteExact = normalizeQuoteText(quoteRaw).slice(0, 2000);
  let quotePrefix: string | undefined;
  let quoteSuffix: string | undefined;
  if (block) {
    const indexed = indexBlockText(block);
    let start = indexedBoundary(indexed, range.startContainer, range.startOffset);
    let end = indexedBoundary(indexed, range.endContainer, range.endOffset);
    while (start < end && indexed.text[start] === " ") start += 1;
    while (end > start && indexed.text[end - 1] === " ") end -= 1;
    if (end > start) {
      quoteExact = indexed.text.slice(start, end).slice(0, 2000);
      quotePrefix = indexed.text.slice(Math.max(0, start - 32), start);
      quoteSuffix = indexed.text.slice(start + quoteExact.length, start + quoteExact.length + 32);
    }
  }
  const anchorBlock = block?.closest("[data-block-id]") ?? (block?.matches("[data-block-id]") ? block : null);
  return {
    blockId: anchorBlock?.getAttribute("data-block-id") ?? undefined,
    quoteExact,
    quotePrefix,
    quoteSuffix,
    quoteRaw,
    snippetKind: sameCode ? "code" : block ? snippetKindFor(block) : undefined,
    snippetLanguage: sameCode ? codeLanguage(startPre) : undefined,
    blockIndex: blockIndexOf(root, anchorBlock),
    text,
  };
}

function quoteFor(note: Note): string {
  return normalizeQuoteText(note.quoteExact ?? note.quoteRaw ?? "");
}

function anchorBlocks(root: HTMLElement): Element[] {
  return [...root.querySelectorAll("[data-block-id], table")];
}

function readingBlockIndex(root: HTMLElement, block: Element | null): number | null {
  if (!block) return null;
  const blocks = [...root.querySelectorAll("[data-block-id]")];
  const index = blocks.indexOf(block);
  return index >= 0 ? index : null;
}

/** Derive anchor state strictly from quotes when a quote exists; a stale blockId is never a fallback. */
export function deriveNoteAnchor(note: Note, root: HTMLElement): NoteAnchor {
  const quote = quoteFor(note);
  if (!quote && !note.blockId) return { state: "free", block: null, blockIndex: null, quoteOffset: null, uniqueCandidate: false };
  if (quote) {
    const candidates = anchorBlocks(root).filter((block) => quoteRangeInBlock(block, note).index >= 0);
    if (candidates.length === 0) return { state: "detached", block: null, blockIndex: note.blockIndex ?? null, quoteOffset: null, uniqueCandidate: false };
    const preferred = candidates.length === 1
      ? candidates[0]!
      : candidates.find((block) => block.getAttribute("data-block-id") === note.blockId);
    if (!preferred) return { state: "detached", block: null, blockIndex: note.blockIndex ?? null, quoteOffset: null, uniqueCandidate: false };
    const range = quoteRangeInBlock(preferred, note);
    return {
      state: "anchored",
      block: preferred,
      blockIndex: readingBlockIndex(root, preferred),
      quoteOffset: range.index >= 0 ? range.index : null,
      uniqueCandidate: candidates.length === 1,
    };
  }
  const byId = root.querySelector(`[data-block-id="${CSS.escape(note.blockId!)}"]`);
  return byId
    ? { state: "anchored", block: byId, blockIndex: readingBlockIndex(root, byId), quoteOffset: null, uniqueCandidate: true }
    : { state: "detached", block: null, blockIndex: note.blockIndex ?? null, quoteOffset: null, uniqueCandidate: false };
}

export type NoteSortMode = "reading" | "newest" | "oldest" | "updated";

function time(note: Note, key: "createdAt" | "updatedAt"): number {
  const value = Date.parse(note[key]);
  return Number.isFinite(value) ? value : 0;
}

export function compareNotes(a: Note, b: Note, anchors: Map<string, NoteAnchor>, mode: NoteSortMode): number {
  if (mode === "newest") return time(b, "createdAt") - time(a, "createdAt") || a.id.localeCompare(b.id);
  if (mode === "oldest") return time(a, "createdAt") - time(b, "createdAt") || a.id.localeCompare(b.id);
  if (mode === "updated") return time(b, "updatedAt") - time(a, "updatedAt") || a.id.localeCompare(b.id);
  const aa = anchors.get(a.id) ?? deriveFallbackAnchor(a);
  const bb = anchors.get(b.id) ?? deriveFallbackAnchor(b);
  const rank = { anchored: 0, detached: 1, free: 2 } as const;
  if (rank[aa.state] !== rank[bb.state]) return rank[aa.state] - rank[bb.state];
  if (aa.state === "anchored") {
    return (aa.blockIndex ?? Number.MAX_SAFE_INTEGER) - (bb.blockIndex ?? Number.MAX_SAFE_INTEGER)
      || (aa.quoteOffset ?? Infinity) - (bb.quoteOffset ?? Infinity)
      || time(a, "createdAt") - time(b, "createdAt")
      || a.id.localeCompare(b.id);
  }
  if (aa.state === "detached") {
    return (a.blockIndex ?? Number.MAX_SAFE_INTEGER) - (b.blockIndex ?? Number.MAX_SAFE_INTEGER)
      || time(a, "createdAt") - time(b, "createdAt")
      || a.id.localeCompare(b.id);
  }
  return time(a, "createdAt") - time(b, "createdAt") || a.id.localeCompare(b.id);
}

function deriveFallbackAnchor(note: Note): NoteAnchor {
  return {
    state: !note.blockId && !note.quoteExact && !note.quoteRaw ? "free" : "detached",
    block: null,
    blockIndex: note.blockIndex ?? null,
    quoteOffset: null,
    uniqueCandidate: false,
  };
}

export function sortNotes(notes: Note[], anchors: Map<string, NoteAnchor>, mode: NoteSortMode): Note[] {
  return [...notes].sort((a, b) => compareNotes(a, b, anchors, mode));
}
