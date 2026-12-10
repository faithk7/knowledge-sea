"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import type { Job, Note, NoteReply } from "../lib/store/types";
import { renderArticleDiagrams } from "./article-diagrams";
import { highlightCodeBlocks } from "./code-highlight";


function textWithoutControls(element: Element): string {
  const clone = element.cloneNode(true) as Element;
  clone.querySelectorAll("button").forEach((button) => button.remove());
  return (clone.textContent ?? "").replace(/\s+/g, " ").trim();
}

function normalizeQuoteText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

type TextPoint = { node: Text; offset: number };
type TextNodeIndex = { node: Text; offsets: number[]; start: number };
type IndexedBlockText = { text: string; positions: TextPoint[]; nodes: TextNodeIndex[]; byNode: Map<Text, TextNodeIndex> };
type TextSlice = { node: Text; start: number; end: number };

function indexBlockText(element: Element): IndexedBlockText {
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

function indexedBoundary(indexed: IndexedBlockText, container: Node, offset: number): number {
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

function quoteIndexInText(text: string, exact: string, prefix: string | null, suffix: string | null): number {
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

function quoteRangeInBlock(block: Element, note: Note): { indexed: IndexedBlockText; index: number; quote: string } {
  const indexed = indexBlockText(block);
  const quote = normalizeQuoteText(note.quoteExact ?? "");
  return { indexed, index: quoteIndexInText(indexed.text, quote, note.quotePrefix, note.quoteSuffix), quote };
}

function slicesForQuote(indexed: IndexedBlockText, start: number, end: number): TextSlice[] {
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

function unwrapNoteHighlights(root: HTMLElement) {
  for (const mark of root.querySelectorAll("mark.note-highlight")) {
    const parent = mark.parentNode;
    if (!parent) continue;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    parent.removeChild(mark);
  }
  root.normalize();
}

function highlightNoteInBlock(block: Element, note: Note, open: (trigger: HTMLElement) => void): boolean {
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

function noteExcerpt(note: Note): string {
  return note.body.replace(/\s+/g, " ").trim().slice(0, 40) || note.id;
}

const mutationTimeoutMessage = "请求超时，请确认本地开发服务已重启并正常运行";

function errorMessage(error: unknown, fallback: string): string {
  if ((error as { name?: string } | null)?.name === "TimeoutError") return mutationTimeoutMessage;
  return error instanceof Error ? error.message : fallback;
}

function mutationFetch(input: RequestInfo | URL, init: RequestInit = {}) {
  return fetch(input, { ...init, signal: AbortSignal.timeout(15000) });
}

function highlightCommentary(note: Note): string {
  const body = note.body.trim();
  const quote = note.quoteExact?.trim() ?? "";
  const withoutMarker = body.startsWith("划线：") ? body.slice("划线：".length).trim() : body;
  if (body.startsWith("划线：") && quote.startsWith(withoutMarker)) return "";
  if (quote && withoutMarker.startsWith(quote)) return withoutMarker.slice(quote.length).trim();
  return quote === withoutMarker ? "" : withoutMarker;
}

function noteDisplayBody(note: Note): string {
  const commentary = highlightCommentary(note);
  return commentary || (note.quoteExact ? "" : note.body);
}

function nearestSelectionBlock(node: Node | null): Element | null {
  const element = node instanceof Element ? node : node?.parentElement;
  if (!element) return null;
  const block = element.closest("[data-block-id]");
  if (block) return block;
  const cell = element.closest("td, th");
  if (cell) return cell.closest("table");
  return element.closest("pre, table");
}


type SelectionState = {
  blockId?: string;
  quoteExact?: string;
  quotePrefix?: string;
  quoteSuffix?: string;
  text?: string;
};

type RectSnapshot = {
  left: number;
  top: number;
  width: number;
  height: number;
};

type BubbleState = {
  source: "selection" | "block";
  anchor: SelectionState;
  rect: RectSnapshot;
  mode: "toolbar" | "composer";
  composerKind: "note" | "question";
};

type BubbleLayout = {
  left: number;
  top: number;
  placement: "above" | "below";
  caretLeft: number;
};

const rectSnapshot = (rect: RectSnapshot): RectSnapshot => ({
  left: rect.left,
  top: rect.top,
  width: rect.width,
  height: rect.height,
});

export function computeBubblePosition(
  anchor: RectSnapshot,
  viewport: { width: number; height: number },
  bubble: { width: number; height: number },
  margin = 12,
  offset = 10,
) {
  const maxLeft = Math.max(margin, viewport.width - bubble.width - margin);
  const desiredLeft = anchor.left + anchor.width / 2 - bubble.width / 2;
  const left = Math.min(Math.max(desiredLeft, margin), maxLeft);
  const belowTop = anchor.top + anchor.height + offset;
  const aboveTop = anchor.top - bubble.height - offset;
  const fitsBelow = belowTop + bubble.height <= viewport.height - margin;
  const fitsAbove = aboveTop >= margin;
  const placement: "above" | "below" = fitsBelow || !fitsAbove ? "below" : "above";
  const top = placement === "below" ? belowTop : aboveTop;
  const anchorCenter = anchor.left + anchor.width / 2;
  const caretMax = Math.max(18, bubble.width - 18);
  const caretLeft = Math.min(Math.max(anchorCenter - left, 18), caretMax);
  return { left, top, placement, caretLeft };
}

async function copyText(text: string) {
  let clipboardError: Error | null = null;
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch (error) {
      clipboardError = error instanceof Error ? error : new Error("复制失败");
    }
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.inset = "0 auto auto 0";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  const copied = document.execCommand("copy");
  textarea.remove();
  if (!copied) throw clipboardError ?? new Error("复制失败");
}

function BubbleIcon({ children }: { children: ReactNode }) {
  return (
    <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

const REWRITE_PRESETS = ["图解化密集段落", "补充核心源码片段", "融入笔记与问答结论", "完善参考来源与延伸阅读", "精简重构"] as const;
const REWRITE_GUIDANCE = "默认保留核心事实与结构，融合已选笔记/问答，补充图解与可复现源码片段，并按三分组完善文末「参考来源」（源码、高星相关仓库、深度文章/官方资料）。";

function noteStatusLabel(status: Note["status"]): string | null {
  if (status === "queued") return "回答中…";
  if (status === "answered") return "已回答";
  if (status === "resolved") return "已解决";
  return null;
}

export function ArticleWorkbench({ slug, html }: { slug: string; html: string }) {
  const local = process.env.NEXT_PUBLIC_LOCAL_SERVICE === "1";
  const workbenchRef = useRef<HTMLDivElement>(null);
  const proseRef = useRef<HTMLDivElement>(null);
  const drawerRef = useRef<HTMLElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const inlineComposerRef = useRef<HTMLTextAreaElement>(null);
  const noteActionRef = useRef<HTMLButtonElement>(null);
  const questionActionRef = useRef<HTMLButtonElement>(null);
  const openTriggerRef = useRef<HTMLElement | null>(null);
  const bubbleTriggerRef = useRef<HTMLElement | null>(null);
  const composerReturnFocusRef = useRef<"note" | "question" | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const restoreFocusRef = useRef(false);
  const [open, setOpen] = useState(false);
  const [focusTarget, setFocusTarget] = useState<"composer" | "panel" | null>(null);
  const [notes, setNotes] = useState<Note[]>([]);
  const [replies, setReplies] = useState<NoteReply[]>([]);
  const [locatedIds, setLocatedIds] = useState<Set<string>>(() => new Set());
  const [selection, setSelection] = useState<SelectionState | null>(null);
  const [bubble, setBubble] = useState<BubbleState | null>(null);
  const [bubbleLayout, setBubbleLayout] = useState<BubbleLayout | null>(null);
  const [inlineBody, setInlineBody] = useState("");
  const [bubbleError, setBubbleError] = useState("");
  const [copied, setCopied] = useState(false);
  const [body, setBody] = useState("");
  const [standaloneQuote, setStandaloneQuote] = useState("");
  const [showQuoteInput, setShowQuoteInput] = useState(false);
  const [kind, setKind] = useState<"note" | "question">("note");
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [pendingNoteId, setPendingNoteId] = useState<string | null>(null);
  const editTextareaRef = useRef<HTMLTextAreaElement>(null);
  const editButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const rewriteInstructionRef = useRef<HTMLTextAreaElement>(null);
  const quickRewriteInstructionRef = useRef<HTMLTextAreaElement>(null);
  const stickyRewriteRef = useRef<HTMLDivElement>(null);
  const followupTextareaRef = useRef<HTMLTextAreaElement>(null);
  const followupButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const deleteButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const cancelDeleteRef = useRef<HTMLButtonElement>(null);
  const focusRewriteInputRef = useRef(false);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [editingBody, setEditingBody] = useState("");
  const [editingBusyId, setEditingBusyId] = useState<string | null>(null);
  const [noteMutationId, setNoteMutationId] = useState<string | null>(null);
  const [confirmDeleteNoteId, setConfirmDeleteNoteId] = useState<string | null>(null);
  const [rewriteMarks, setRewriteMarks] = useState<Record<string, boolean>>({});
  const [rewriteInstruction, setRewriteInstruction] = useState("");
  const [rewriteCollapsed, setRewriteCollapsed] = useState(false);
  const [quickRewriteOpen, setQuickRewriteOpen] = useState(false);
  const [activeNoteId, setActiveNoteId] = useState<string | null>(null);
  const [expandedFollowupId, setExpandedFollowupId] = useState<string | null>(null);
  const [articleRepos, setArticleRepos] = useState<string[]>([]);
  const [useDeepWiki, setUseDeepWiki] = useState(true);
  const [markNotesResolved, setMarkNotesResolved] = useState(false);
  const [clearNotes, setClearNotes] = useState(false);
  const [rewriteBusy, setRewriteBusy] = useState(false);
  const [rewriteJob, setRewriteJob] = useState<Job | null>(null);
  const [editError, setEditError] = useState("");
  const [rewriteError, setRewriteError] = useState("");

  useEffect(() => {
    const root = proseRef.current;
    if (!root) return;
    let cleanup: (() => void) | undefined;
    const frame = requestAnimationFrame(() => {
      if (proseRef.current === root) cleanup = renderArticleDiagrams(root);
    });
    return () => {
      cancelAnimationFrame(frame);
      cleanup?.();
    };
  }, [html]);

  const load = useCallback(async () => {
    const response = await fetch(`/api/articles/${encodeURIComponent(slug)}/notes/`);
    if (response.ok) {
      const data = (await response.json()) as { notes: Note[]; replies: NoteReply[]; repos?: string[] };
      setNotes(data.notes);
      setReplies(data.replies);
      setArticleRepos(data.repos ?? []);
    }
  }, [slug]);

  useEffect(() => {
    if (!local) return;
    void load();
  }, [load, local]);

  useEffect(() => {
    setRewriteMarks((current) => {
      const next = { ...current };
      for (const note of notes) {
        if (!(note.id in next)) next[note.id] = note.status !== "resolved";
      }
      return next;
    });
  }, [notes]);

  useEffect(() => {
    setUseDeepWiki(articleRepos.length > 0);
  }, [articleRepos.length]);

  const updateClearNotes = (checked: boolean) => {
    setClearNotes(checked);
    if (checked) setMarkNotesResolved(false);
  };

  const loadActiveRewrite = useCallback(async () => {
    const response = await fetch(`/api/articles/${encodeURIComponent(slug)}/rewrite/`);
    if (!response.ok) return;
    const data = (await response.json()) as { job: Job | null };
    if (data.job) setRewriteJob(data.job);
  }, [slug]);

  useEffect(() => {
    if (!local) return;
    void loadActiveRewrite();
  }, [loadActiveRewrite, local]);

  const rewriteJobActive = rewriteJob?.status === "queued" || rewriteJob?.status === "running";
  useEffect(() => {
    if (!local || !rewriteJobActive) return;
    const timer = setInterval(async () => {
      const response = await fetch("/api/jobs/");
      if (!response.ok) return;
      const data = (await response.json()) as { jobs: Job[] };
      const latest = data.jobs.find((job) => {
        if (job.type !== "rewrite_article") return false;
        try {
          return (JSON.parse(job.payloadJson) as { slug?: string }).slug === slug;
        } catch {
          return false;
        }
      });
      if (latest) setRewriteJob(latest);
    }, 4000);
    return () => clearInterval(timer);
  }, [local, rewriteJobActive, slug]);

  const hasQueuedNotes = notes.some((n) => n.status === "queued");
  useEffect(() => {
    if (!local || !hasQueuedNotes) return;
    const timer = setInterval(() => void load(), 5000);
    return () => clearInterval(timer);
  }, [load, local, hasQueuedNotes]);

  const openDrawer = (trigger: HTMLElement | null, target: "composer" | "panel", options: { noteId?: string } = {}) => {
    openTriggerRef.current = trigger ?? toggleRef.current;
    setActiveNoteId(options.noteId ?? null);
    setQuickRewriteOpen(false);
    setOpen(true);
    setFocusTarget(target);
  };

  const closeDrawer = (restoreFocus = true) => {
    restoreFocusRef.current = restoreFocus;
    setFocusTarget(null);
    setOpen(false);
  };

  const clearCloseTimer = () => {
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = null;
  };

  const closeBubble = useCallback((restoreFocus = false) => {
    clearCloseTimer();
    composerReturnFocusRef.current = null;
    setBubble(null);
    setBubbleLayout(null);
    setInlineBody("");
    setBubbleError("");
    setCopied(false);
    const trigger = bubbleTriggerRef.current;
    bubbleTriggerRef.current = null;
    if (restoreFocus && trigger?.isConnected) trigger.focus();
  }, []);

  const openBubble = useCallback((anchor: SelectionState, rect: RectSnapshot, source: "selection" | "block", trigger: HTMLElement | null) => {
    clearCloseTimer();
    bubbleTriggerRef.current = trigger;
    composerReturnFocusRef.current = null;
    setBubbleLayout(null);
    setInlineBody("");
    setBubbleError("");
    setCopied(false);
    const documentRect = {
      left: rect.left + window.scrollX,
      top: rect.top + window.scrollY,
      width: rect.width,
      height: rect.height,
    };
    setBubble({ source, anchor, rect: documentRect, mode: "toolbar", composerKind: "note" });
  }, []);

  useEffect(() => () => clearCloseTimer(), []);

  useEffect(() => {
    if (!open || !focusTarget) return;
    const frame = requestAnimationFrame(() => {
      (focusTarget === "composer" ? composerRef.current : drawerRef.current)?.focus();
      setFocusTarget(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [focusTarget, open]);

  useEffect(() => {
    if (!open || rewriteCollapsed || !focusRewriteInputRef.current) return;
    const frame = requestAnimationFrame(() => {
      rewriteInstructionRef.current?.focus();
      focusRewriteInputRef.current = false;
    });
    return () => cancelAnimationFrame(frame);
  }, [open, rewriteCollapsed]);

  useEffect(() => {
    if (!open || !activeNoteId) return;
    const frame = requestAnimationFrame(() => {
      const card = drawerRef.current?.querySelector<HTMLElement>(`article.note[data-note-id="${CSS.escape(activeNoteId)}"]`);
      if (!card) return;
      const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (typeof card.scrollIntoView === "function") card.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "center" });
      card.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [activeNoteId, notes, open]);

  useEffect(() => {
    if (!activeNoteId) return;
    const timer = window.setTimeout(() => setActiveNoteId(null), 1800);
    return () => window.clearTimeout(timer);
  }, [activeNoteId]);

  useEffect(() => {
    if (!expandedFollowupId) return;
    const frame = requestAnimationFrame(() => followupTextareaRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [expandedFollowupId]);

  useEffect(() => {
    if (!confirmDeleteNoteId) return;
    const frame = requestAnimationFrame(() => cancelDeleteRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [confirmDeleteNoteId]);

  useEffect(() => {
    if (open || !restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    const trigger = openTriggerRef.current;
    const frame = requestAnimationFrame(() => {
      (trigger?.isConnected ? trigger : toggleRef.current)?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  useEffect(() => {
    if (!local || !open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      const target = event.target;
      if (selection && target instanceof Node && drawerRef.current?.contains(target)) {
        setSelection(null);
        setStatus("已清除选区");
        return;
      }
      closeDrawer();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [local, open, selection]);

  useEffect(() => {
    const captureSelection = () => {
      const root = proseRef.current;
      const sel = window.getSelection();
      if (!root || !sel || sel.isCollapsed || !sel.anchorNode || !sel.focusNode) return;
      if (!root.contains(sel.anchorNode) || !root.contains(sel.focusNode)) return;
      const text = sel.toString().replace(/\s+/g, " ").trim();
      if (!text) return;
      let rect: RectSnapshot | null = null;
      if (sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);
        const bounds = range.getBoundingClientRect();
        const first = range.getClientRects()[0];
        const source = bounds.width || bounds.height ? bounds : first;
        if (source) rect = rectSnapshot(source);
      }
      if (!rect) return;
      const block = nearestSelectionBlock(sel.anchorNode) ?? nearestSelectionBlock(sel.focusNode);
      let exact = text.slice(0, 500);
      let quotePrefix: string | undefined;
      let quoteSuffix: string | undefined;
      if (block && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);
        const indexed = indexBlockText(block);
        let start = indexedBoundary(indexed, range.startContainer, range.startOffset);
        let end = indexedBoundary(indexed, range.endContainer, range.endOffset);
        while (start < end && indexed.text[start] === " ") start += 1;
        while (end > start && indexed.text[end - 1] === " ") end -= 1;
        if (end > start) {
          exact = indexed.text.slice(start, end).slice(0, 500);
          quotePrefix = indexed.text.slice(Math.max(0, start - 32), start);
          quoteSuffix = indexed.text.slice(start + exact.length, start + exact.length + 32);
        }
      }
      openBubble({
        blockId: block?.getAttribute("data-block-id") ?? undefined,
        quoteExact: exact,
        quotePrefix,
        quoteSuffix,
        text,
      }, rect, "selection", null);
    };
    const onMouseUp = (event: MouseEvent) => {
      if (event.target instanceof Node && bubbleRef.current?.contains(event.target)) return;
      captureSelection();
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === "Escape") return;
      if (event.target instanceof Node && bubbleRef.current?.contains(event.target)) return;
      captureSelection();
    };
    document.addEventListener("mouseup", onMouseUp);
    document.addEventListener("keyup", onKeyUp);
    return () => {
      document.removeEventListener("mouseup", onMouseUp);
      document.removeEventListener("keyup", onKeyUp);
    };
  }, [openBubble]);

  const collapseComposer = useCallback(() => {
    setBubble((current) => {
      if (!current) return current;
      composerReturnFocusRef.current = current.composerKind;
      return { ...current, mode: "toolbar" };
    });
    setInlineBody("");
    setBubbleError("");
  }, []);

  useEffect(() => {
    if (!bubble) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && bubbleRef.current?.contains(event.target)) return;
      closeBubble(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      if (bubble.mode === "composer") collapseComposer();
      else closeBubble(true);
    };
    const onResize = () => closeBubble(false);
    const onSelectionChange = () => {
      if (bubble.source !== "selection" || bubble.mode !== "toolbar") return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) closeBubble(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("selectionchange", onSelectionChange);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("selectionchange", onSelectionChange);
      window.removeEventListener("resize", onResize);
    };
  }, [bubble, closeBubble, collapseComposer]);

  useEffect(() => {
    if (!bubble) return;
    const element = bubbleRef.current;
    const container = workbenchRef.current;
    if (!element || !container) return;
    const updatePosition = () => {
      const anchor = {
        left: bubble.rect.left - window.scrollX,
        top: bubble.rect.top - window.scrollY,
        width: bubble.rect.width,
        height: bubble.rect.height,
      };
      const position = computeBubblePosition(
        anchor,
        { width: window.innerWidth, height: window.innerHeight },
        { width: element.offsetWidth, height: element.offsetHeight },
      );
      const containerRect = container.getBoundingClientRect();
      const next = {
        left: position.left - containerRect.left,
        top: position.top - containerRect.top,
        placement: position.placement,
        caretLeft: position.caretLeft,
      };
      setBubbleLayout((current) => (
        current &&
        Math.abs(current.left - next.left) < 0.5 &&
        Math.abs(current.top - next.top) < 0.5 &&
        Math.abs(current.caretLeft - next.caretLeft) < 0.5 &&
        current.placement === next.placement
          ? current
          : next
      ));
    };
    updatePosition();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updatePosition);
    observer.observe(element);
    return () => observer.disconnect();
  }, [bubble, bubbleError, copied]);

  useEffect(() => {
    if (!bubble) return;
    if (bubble.mode === "composer") {
      inlineComposerRef.current?.focus();
      return;
    }
    const targetKind = composerReturnFocusRef.current;
    if (!targetKind) return;
    composerReturnFocusRef.current = null;
    const target = targetKind === "question" ? questionActionRef.current : noteActionRef.current;
    target?.focus();
  }, [bubble]);

  const postNote = async (noteKind: "note" | "question", noteBody: string, anchor: SelectionState) => {
    const response = await mutationFetch(`/api/articles/${encodeURIComponent(slug)}/notes/`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-knowledge-sea-mutation": "1" },
      body: JSON.stringify({ kind: noteKind, body: noteBody, ...anchor }),
    });
    const data = (await response.json()) as { note?: Note; error?: string };
    if (!response.ok || !data.note) throw new Error(data.error ?? "保存失败");
    return data.note;
  };

  const includeInRewrite = (noteId: string) => {
    setRewriteMarks((current) => ({ ...current, [noteId]: true }));
  };

  const parseFreeformQuoteAndText = (rawBody: string, explicitQuote: string): { quote?: string; text: string } => {
    const trimmedQuote = explicitQuote.replace(/\s+/g, " ").trim();
    if (trimmedQuote) return { quote: trimmedQuote.slice(0, 500), text: rawBody.trim() };
    const lines = rawBody.split(/\r?\n/);
    const quoted: string[] = [];
    let index = 0;
    while (index < lines.length && /^\s*>\s?/.test(lines[index] ?? "")) {
      const cleaned = (lines[index] ?? "").replace(/^\s*>\s?/, "").trim();
      if (cleaned) quoted.push(cleaned);
      index += 1;
    }
    while (index < lines.length && !(lines[index] ?? "").trim()) index += 1;
    const rest = lines.slice(index).join("\n").trim();
    if (quoted.length > 0 && rest) {
      return { quote: quoted.join(" ").slice(0, 500), text: rest };
    }
    return { text: rawBody.trim() };
  };

  const submitNote = async () => {
    const parsed = selection ? { text: body.trim() } : parseFreeformQuoteAndText(body, standaloneQuote);
    const noteBody = parsed.text || (parsed.quote ? `引用：${parsed.quote.slice(0, 120)}` : "");
    if (!noteBody) return;
    setBusy(true); setError(""); setStatus("");
    try {
      const anchor: SelectionState = selection
        ? selection
        : parsed.quote
          ? { quoteExact: parsed.quote }
          : {};
      const note = await postNote(kind, noteBody, anchor);
      includeInRewrite(note.id);
      setBody(""); setStandaloneQuote(""); setShowQuoteInput(false); setSelection(null);
      if (kind === "question") await ask(note.id);
      else await load();
      setStatus(kind === "question" ? "已保存问题，正在生成回答" : "已保存笔记");
    } catch (e) { setError(errorMessage(e, "保存失败")); }
    finally { setBusy(false); }
  };

  const ask = async (noteId: string) => {
    const response = await mutationFetch(`/api/notes/${encodeURIComponent(noteId)}/ask/`, { method: "POST", headers: { "x-knowledge-sea-mutation": "1" } });
    if (!response.ok) throw new Error((await response.json()).error ?? "提问失败");
    await load();
  };

  const copyAnchor = async () => {
    if (!bubble) return;
    const text = (bubble.anchor.text ?? bubble.anchor.quoteExact ?? "").trim();
    if (!text) return;
    setBubbleError("");
    try {
      await copyText(text);
      setCopied(true);
      setStatus("已复制");
      clearCloseTimer();
      closeTimerRef.current = window.setTimeout(() => closeBubble(false), 650);
    } catch {
      setBubbleError("复制失败，请手动复制");
    }
  };

  const saveHighlight = async (anchor: SelectionState) => {
    const quote = (anchor.text ?? anchor.quoteExact ?? "").replace(/\s+/g, " ").trim();
    if (!quote) return false;
    const note = await postNote("note", `划线：${quote.slice(0, 120)}`, anchor);
    includeInRewrite(note.id);
    await load();
    return true;
  };

  const quickHighlight = async () => {
    if (!bubble || busy) return;
    setBusy(true); setBubbleError(""); setStatus("");
    try {
      if (await saveHighlight(bubble.anchor)) {
        setStatus("已划线保存");
        closeBubble(false);
      }
    } catch (e) { setBubbleError(errorMessage(e, "划线保存失败")); }
    finally { setBusy(false); }
  };

  const highlightSidebarSelection = async () => {
    if (!selection || busy) return;
    setBusy(true); setError(""); setStatus("");
    try {
      if (await saveHighlight(selection)) {
        setSelection(null);
        setStatus("已划线保存并纳入改写");
      }
    } catch (e) { setError(errorMessage(e, "划线保存失败")); }
    finally { setBusy(false); }
  };

  const openInlineComposer = (composerKind: "note" | "question") => {
    setInlineBody("");
    setBubbleError("");
    setBubble((current) => current ? { ...current, mode: "composer", composerKind } : current);
  };

  const submitInline = async () => {
    if (!bubble || !inlineBody.trim() || busy) return;
    setBusy(true); setBubbleError(""); setStatus("");
    try {
      const note = await postNote(bubble.composerKind, inlineBody.trim(), bubble.anchor);
      includeInRewrite(note.id);
      if (bubble.composerKind === "question") await ask(note.id);
      else await load();
      setStatus(bubble.composerKind === "question" ? "已保存问题，正在生成回答" : "已保存笔记");
      closeBubble(false);
    } catch (e) { setBubbleError(errorMessage(e, bubble.composerKind === "question" ? "提问失败" : "保存失败")); }
    finally { setBusy(false); }
  };

  const openDrawerFromBubble = () => {
    if (!bubble) return;
    setSelection(bubble.anchor);
    openDrawer(bubbleTriggerRef.current, "panel");
    closeBubble(false);
  };

  const closeFollowup = (noteId: string, restoreFocus = true) => {
    setExpandedFollowupId(null);
    if (restoreFocus) requestAnimationFrame(() => followupButtonRefs.current.get(noteId)?.focus());
  };

  const followUp = async (note: Note, input: HTMLTextAreaElement) => {
    const value = input.value.trim();
    if (!value || pendingNoteId === note.id) return;
    setPendingNoteId(note.id); setError(""); setStatus("");
    try {
      const response = await mutationFetch(`/api/notes/${encodeURIComponent(note.id)}/replies/`, {
        method: "POST", headers: { "content-type": "application/json", "x-knowledge-sea-mutation": "1" }, body: JSON.stringify({ body: value }),
      });
      if (!response.ok) throw new Error((await response.json()).error ?? "追问失败");
      input.value = "";
      await ask(note.id);
      closeFollowup(note.id);
      setStatus("已发送追问，正在重新生成回答");
    } catch (e) { setError(errorMessage(e, "追问失败")); }
    finally { setPendingNoteId((current) => current === note.id ? null : current); }
  };

  const regenerate = async (note: Note) => {
    if (pendingNoteId === note.id) return;
    setPendingNoteId(note.id); setError(""); setStatus("");
    try {
      await ask(note.id);
      setStatus("已加入重新生成队列");
    } catch (e) { setError(errorMessage(e, "重新生成失败")); }
    finally { setPendingNoteId((current) => current === note.id ? null : current); }
  };

  const locateBlock = (note: Note): Element | null => {
    const root = proseRef.current;
    if (!root) return null;
    const byId = note.blockId ? root.querySelector(`[data-block-id="${CSS.escape(note.blockId)}"]`) : null;
    if (byId && (!note.quoteExact || quoteRangeInBlock(byId, note).index >= 0)) return byId;
    if (note.quoteExact) {
      const match = [...root.querySelectorAll("[data-block-id], table")].find((block) => quoteRangeInBlock(block, note).index >= 0);
      if (match) return match;
    }
    return byId;
  };

  useEffect(() => {
    const root = proseRef.current;
    if (!root || !local) return;
    root.querySelectorAll(".block-anchor-action").forEach((x) => x.remove());
    for (const block of root.querySelectorAll("[data-block-id]")) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "block-anchor-action";
      button.textContent = "+";
      button.title = "为此段落添加笔记或提问";
      button.setAttribute("aria-label", "为此段落添加笔记或提问");
      button.onclick = () => {
        const text = textWithoutControls(block);
        openBubble({
          blockId: block.getAttribute("data-block-id") ?? undefined,
          quoteExact: text.slice(0, 120),
          text: text.slice(0, 240),
        }, rectSnapshot(button.getBoundingClientRect()), "block", button);
      };
      block.appendChild(button);
    }
    return () => { root.querySelectorAll(".block-anchor-action").forEach((x) => x.remove()); };
  }, [html, local, openBubble]);

  useEffect(() => {
    const root = proseRef.current;
    if (!root) return;
    highlightCodeBlocks(root);
    if (!local) return;
    unwrapNoteHighlights(root);
    root.querySelectorAll(".note-marker").forEach((x) => x.remove());
    const found = new Set<string>();
    for (const note of notes) {
      const block = locateBlock(note);
      if (!block) continue;
      found.add(note.id);
      const highlighted = note.quoteExact ? highlightNoteInBlock(block, note, (trigger) => openDrawer(trigger, "panel", { noteId: trigger.dataset.noteId ?? note.id })) : false;
      if (!highlighted && note.kind === "question") {
        const marker = document.createElement("button");
        marker.type = "button";
        marker.className = "note-marker";
        marker.textContent = "?";
        marker.title = note.body.slice(0, 120);
        marker.setAttribute("aria-label", `打开问题：${noteExcerpt(note)}`);
        marker.onclick = () => openDrawer(marker, "panel", { noteId: note.id });
        block.appendChild(marker);
      }
    }
    setLocatedIds(found);
    return () => {
      unwrapNoteHighlights(root);
      root.querySelectorAll(".note-marker").forEach((x) => x.remove());
    };
  }, [notes, html, local]);

  const mutateNote = async (note: Note, patch: { body?: string; status?: Note["status"] }): Promise<boolean> => {
    if (noteMutationId === note.id) return false;
    setNoteMutationId(note.id); setError(""); setStatus("");
    try {
      const response = await mutationFetch(`/api/notes/${encodeURIComponent(note.id)}/`, {
        method: "PATCH", headers: { "content-type": "application/json", "x-knowledge-sea-mutation": "1" }, body: JSON.stringify(patch),
      });
      const data = await response.json().catch(() => null) as { error?: string } | null;
      if (!response.ok) throw new Error(data?.error ?? "更新失败");
      await load();
      setStatus(patch.status === "resolved" ? "已标记为解决" : patch.status ? "笔记状态已更新" : "笔记已更新");
      return true;
    } catch (e) {
      const message = errorMessage(e, "更新失败");
      if (patch.body === undefined) setError(message);
      else setEditError(message);
      return false;
    } finally {
      setNoteMutationId((current) => current === note.id ? null : current);
    }
  };

  const startEdit = (note: Note) => {
    setEditError("");
    setEditingNoteId(note.id);
    setEditingBody(noteDisplayBody(note));
  };

  useEffect(() => {
    if (!editingNoteId) return;
    const frame = requestAnimationFrame(() => editTextareaRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [editingNoteId]);

  const finishEdit = (noteId: string, restoreFocus: boolean) => {
    setEditingNoteId(null);
    setEditingBody("");
    setEditError("");
    if (restoreFocus) {
      requestAnimationFrame(() => editButtonRefs.current.get(noteId)?.focus());
    }
  };

  const cancelEdit = (note: Note) => finishEdit(note.id, true);

  const saveEdit = async (note: Note) => {
    const next = editingBody.trim();
    if (!next || editingBusyId === note.id) return;
    setEditingBusyId(note.id); setEditError("");
    try {
      if (await mutateNote(note, { body: next })) finishEdit(note.id, true);
    } finally {
      setEditingBusyId((current) => current === note.id ? null : current);
    }
  };

  const toggleResolved = async (note: Note) => {
    await mutateNote(note, {
      status: note.status === "resolved" ? (noteReplies(note.id).length > 0 ? "answered" : "open") : "resolved",
    });
  };
  const cancelDeleteNote = (noteId: string) => {
    setConfirmDeleteNoteId(null);
    requestAnimationFrame(() => deleteButtonRefs.current.get(noteId)?.focus());
  };

  const removeNote = async (note: Note) => {
    if (noteMutationId === note.id) return;
    setNoteMutationId(note.id); setError(""); setStatus("");
    try {
      const response = await mutationFetch(`/api/notes/${encodeURIComponent(note.id)}/`, { method: "DELETE", headers: { "x-knowledge-sea-mutation": "1" } });
      if (!response.ok && response.status !== 204) throw new Error((await response.json()).error ?? "删除失败");
      setConfirmDeleteNoteId(null);
      await load();
      setStatus("已删除笔记或问答线程");
    } catch (e) { setError(errorMessage(e, "删除失败")); }
    finally { setNoteMutationId((current) => current === note.id ? null : current); }
  };
  const promote = async (note: Note) => {
    setError(""); setStatus("");
    try {
      const response = await mutationFetch(`/api/notes/${encodeURIComponent(note.id)}/promote/`, { method: "POST", headers: { "x-knowledge-sea-mutation": "1" } });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? "升格失败");
      setStatus("已加入主题生成队列");
    } catch (e) { setError(errorMessage(e, "升格失败")); }
  };

  const noteReplies = (id: string) => replies.filter((r) => r.noteId === id);
  const markedNotes = notes.filter((note) => rewriteMarks[note.id]);
  const markAll = (value: boolean) => {
    setRewriteMarks((current) => {
      const next = { ...current };
      for (const note of notes) next[note.id] = value;
      return next;
    });
  };
  const markUnresolvedOnly = () => {
    setRewriteMarks((current) => {
      const next = { ...current };
      for (const note of notes) next[note.id] = note.status !== "resolved";
      return next;
    });
  };
  const appendRewritePreset = (text: string) => {
    setRewriteInstruction((current) => current.trim() ? `${current.trimEnd()}\n${text}` : text);
  };
  const submitRewrite = async () => {
    const noteIds = markedNotes.map((note) => note.id);
    if (rewriteBusy || (!rewriteInstruction.trim() && noteIds.length === 0)) return;
    setRewriteBusy(true); setRewriteError(""); setStatus("");
    try {
      const response = await mutationFetch(`/api/articles/${encodeURIComponent(slug)}/rewrite/`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-knowledge-sea-mutation": "1" },
        body: JSON.stringify({
          instruction: rewriteInstruction.trim(),
          noteIds,
          includeReplies: true,
          useDeepWiki,
          markNotesResolved: clearNotes ? false : markNotesResolved,
          clearNotes,
        }),
      });
      const data = await response.json().catch(() => null) as { job?: Job; deduplicated?: boolean; error?: string } | null;
      if (!response.ok || !data?.job) throw new Error(data?.error ?? "提交改写任务失败");
      setRewriteJob(data.job);
      setStatus(data.deduplicated ? "已有进行中的改写任务" : "改写任务已提交");
    } catch (e) {
      setRewriteError(errorMessage(e, "提交改写任务失败"));
    } finally {
      setRewriteBusy(false);
    }
  };

  const scrollToNote = (note: Note) => {
    const block = locateBlock(note);
    const highlighted = proseRef.current?.querySelector<HTMLElement>(`mark.note-highlight[data-note-id="${CSS.escape(note.id)}"]`);
    const target = highlighted ?? (block instanceof HTMLElement ? block : null);
    if (!target) {
      setStatus("未找到锚定段落");
      return;
    }
    const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (typeof target.scrollIntoView === "function") target.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "center" });
    if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
    target.focus({ preventScroll: true });
    setStatus("已定位到锚定段落");
  };

  const focusRewritePanel = () => {
    setRewriteCollapsed(false);
    focusRewriteInputRef.current = true;
    setQuickRewriteOpen(false);
    if (!open) {
      openDrawer(toggleRef.current, "panel");
      return;
    }
    requestAnimationFrame(() => {
      rewriteInstructionRef.current?.focus();
      focusRewriteInputRef.current = false;
    });
  };

  const onStickyRewriteTrigger = () => {
    if (open) focusRewritePanel();
    else setQuickRewriteOpen((current) => !current);
  };

  useEffect(() => {
    if (!quickRewriteOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && stickyRewriteRef.current?.contains(event.target)) return;
      setQuickRewriteOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      setQuickRewriteOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [quickRewriteOpen]);

  const rewriteJobAttention = rewriteJobActive || rewriteJob?.status === "done";
  const rewriteJobTerminal = rewriteJob?.status === "done" || rewriteJob?.status === "failed" || rewriteJob?.status === "cancelled";
  const stickyRewriteLabel = rewriteJobActive
    ? "改写中…"
    : rewriteJob?.status === "done"
      ? "改写完成 · 刷新"
      : rewriteJobTerminal
        ? "重新提交改写"
        : "改写";
  const rewriteSubmitLabel = rewriteJobTerminal ? "重新提交改写" : "提交改写任务";
  const bubbleQuote = bubble ? (bubble.anchor.text ?? bubble.anchor.quoteExact ?? "") : "";
  const composerLabel = bubble?.composerKind === "question" ? "AI 提问" : "写笔记";
  const bubbleStyle = {
    left: `${bubbleLayout?.left ?? 0}px`,
    top: `${bubbleLayout?.top ?? 0}px`,
    visibility: bubbleLayout ? "visible" : "hidden",
    "--caret-x": `${bubbleLayout?.caretLeft ?? 24}px`,
  } as CSSProperties;
  const preventSelectionLoss = (event: React.MouseEvent) => event.preventDefault();

  return (
    <div className="workbench" ref={workbenchRef}>
      <div className="prose" ref={proseRef} dangerouslySetInnerHTML={{ __html: html }} />
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">{status}</p>
      {bubble && (
        <div
          ref={bubbleRef}
          className={`selection-bubble ${bubbleLayout?.placement ?? "below"} ${bubble.mode === "composer" ? "expanded" : ""}`}
          style={bubbleStyle}
        >
          {bubble.mode === "toolbar" ? (
            <div className="bubble-actions" role="toolbar" aria-label="选区快捷操作">
              <button type="button" className="bubble-action" onMouseDown={preventSelectionLoss} onClick={() => void copyAnchor()} aria-label="复制所选文本">
                <BubbleIcon>
                  {copied ? <path d="m5 10.5 3.2 3.2L15 6.8" /> : <><rect x="6.5" y="5.5" width="9" height="11" rx="2" /><path d="M4.5 13.5v-8a2 2 0 0 1 2-2h7" /></>}
                </BubbleIcon>
                <span>{copied ? "已复制" : "复制"}</span>
              </button>
              {local && (
                <>
                  <button type="button" className="bubble-action" disabled={busy} onMouseDown={preventSelectionLoss} onClick={() => void quickHighlight()} aria-label="划线并保存所选文本">
                    <BubbleIcon><path d="M4 15.5h12" /><path d="m5.5 11.8 6.7-6.7a1.6 1.6 0 0 1 2.3 2.3l-6.7 6.7-3.1.8z" /></BubbleIcon>
                    <span>划线</span>
                  </button>
                  <button type="button" className="bubble-action" ref={noteActionRef} onMouseDown={preventSelectionLoss} onClick={() => openInlineComposer("note")} aria-label="为所选文本写笔记">
                    <BubbleIcon><path d="M5 4.5h10v11H5z" /><path d="M7.5 8h5M7.5 11h3.5" /><path d="m12.8 15.8 2.7-2.7" /></BubbleIcon>
                    <span>写笔记</span>
                  </button>
                  <button type="button" className="bubble-action" ref={questionActionRef} onMouseDown={preventSelectionLoss} onClick={() => openInlineComposer("question")} aria-label="针对所选文本向 AI 提问">
                    <BubbleIcon><path d="M8.2 7.2a2.1 2.1 0 1 1 3 2.4c-.8.6-1.2 1-1.2 2" /><path d="M10 14.5h.01" /><path d="M10 17.5a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15Z" /></BubbleIcon>
                    <span>AI 提问</span>
                  </button>
                  <button type="button" className="bubble-action" onMouseDown={preventSelectionLoss} onClick={openDrawerFromBubble} aria-label="打开全部笔记面板">
                    <BubbleIcon><path d="M5 5.5h10M5 10h10M5 14.5h6" /><path d="M15.5 14.5h.01" /></BubbleIcon>
                    <span>面板{notes.length > 0 ? ` ${notes.length}` : ""}</span>
                  </button>
                </>
              )}
            </div>
          ) : (
            <div className="bubble-composer" role="dialog" aria-label={composerLabel}>
              <blockquote>{bubbleQuote.slice(0, 160)}</blockquote>
              {bubble.composerKind === "question" && (
                <div className="prompt-chips" aria-label="快捷提问">
                  <button type="button" className="prompt-chip" onMouseDown={preventSelectionLoss} onClick={() => { setInlineBody("解释这段"); inlineComposerRef.current?.focus(); }}>解释这段</button>
                </div>
              )}
              <textarea
                ref={inlineComposerRef}
                value={inlineBody}
                onChange={(e) => setInlineBody(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    void submitInline();
                  }
                }}
                rows={3}
                placeholder={bubble.composerKind === "question" ? "针对这段内容提问…" : "记录此刻想法…"}
                aria-label={bubble.composerKind === "question" ? "输入问题" : "输入笔记"}
                aria-describedby="selection-composer-hint"
              />
              <small id="selection-composer-hint" className="hint">按 Ctrl/Cmd + Enter {bubble.composerKind === "question" ? "保存并提问" : "保存笔记"}，Esc 返回</small>
              {bubbleError && <p className="error" role="alert">{bubbleError}</p>}
              <div className="actions bubble-composer-actions">
                <button type="button" disabled={busy || !inlineBody.trim()} aria-busy={busy} onClick={() => void submitInline()}>{busy ? "保存中…" : bubble.composerKind === "question" ? "保存并提问" : "保存笔记"}</button>
                <button type="button" className="bubble-cancel" onClick={collapseComposer}>取消</button>
              </div>
            </div>
          )}
          {bubble.mode === "toolbar" && bubbleError && <p className="error bubble-error" role="alert">{bubbleError}</p>}
        </div>
      )}
      {local && (
        <div className="sticky-rewrite-bar" ref={stickyRewriteRef}>
          <button
            type="button"
            className="sticky-rewrite-trigger"
            aria-expanded={quickRewriteOpen}
            aria-controls="quick-rewrite-popover"
            onClick={onStickyRewriteTrigger}
          >
            {rewriteJobActive && <span className="rewrite-dot active" aria-hidden="true" />}
            <span>{stickyRewriteLabel}</span>
            {markedNotes.length > 0 && <span className="rewrite-count-pill" aria-label={`已纳入 ${markedNotes.length} 条笔记`}>{markedNotes.length}</span>}
          </button>
          {quickRewriteOpen && !open && (
            <div className="quick-rewrite-popover" id="quick-rewrite-popover" role="dialog" aria-label="快速改写">
              {rewriteJob?.status === "done" && (
                <div className="rewrite-status done" role="status">
                  <span>改写完成</span>
                  <button type="button" className="secondary" onClick={() => window.location.reload()}>刷新文章</button>
                </div>
              )}
              <div className="quick-rewrite-head">
                <strong>快速改写</strong>
                <span>已选 {markedNotes.length} / {notes.length} 条笔记</span>
              </div>
              <label htmlFor="quick-rewrite-instruction">改写指令</label>
              <textarea
                id="quick-rewrite-instruction"
                ref={quickRewriteInstructionRef}
                value={rewriteInstruction}
                onChange={(e) => setRewriteInstruction(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    void submitRewrite();
                  }
                }}
                rows={3}
                placeholder="说明想如何改写；也可以只勾选笔记与问答。"
                aria-describedby="quick-rewrite-guidance"
              />
              <label className="check"><input type="checkbox" checked={clearNotes} onChange={(e) => updateClearNotes(e.target.checked)} />改写完成后清除已纳入笔记</label>
              {rewriteError && <p className="error" role="alert">{rewriteError}</p>}
              <div className="actions quick-rewrite-actions">
                <button type="button" disabled={rewriteBusy || rewriteJobActive || (!rewriteInstruction.trim() && markedNotes.length === 0)} aria-busy={rewriteBusy || rewriteJobActive} onClick={() => void submitRewrite()}>{rewriteBusy ? "提交中…" : rewriteJobActive ? "改写进行中…" : rewriteJobTerminal ? "重新提交改写" : "提交改写"}</button>
                <button type="button" className="linklike" onClick={focusRewritePanel}>展开侧栏</button>
              </div>
              <div className="quick-rewrite-footer">
                <p id="quick-rewrite-guidance" className="hint rewrite-guidance">{REWRITE_GUIDANCE}</p>
                <div className="quick-rewrite-suggestions">
                  <span className="quick-rewrite-suggestions-label">建议精修</span>
                  <div className="prompt-chips rewrite-presets" aria-label="常用改写指令">
                    {REWRITE_PRESETS.map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        className="prompt-chip"
                        onClick={() => {
                          appendRewritePreset(preset);
                          quickRewriteInstructionRef.current?.focus();
                        }}
                      >
                        {preset}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
      {local && (
        <button type="button" className="drawer-toggle" ref={toggleRef} onClick={() => open ? closeDrawer(false) : openDrawer(toggleRef.current, "composer")} aria-expanded={open} aria-controls="note-drawer">
          {open ? "收起笔记" : `笔记 / 问答（${notes.length}）`}
        </button>
      )}
      {local && open && (
        <aside className="note-drawer" id="note-drawer" ref={drawerRef} tabIndex={-1} aria-labelledby="note-drawer-title">
          <header className="note-drawer-header">
            <div className="drawer-title-row">
              <h2 id="note-drawer-title">笔记与改写</h2>
              <button type="button" className="close-drawer" aria-label="关闭面板" onClick={() => closeDrawer()}>
                <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true"><path d="m4.5 4.5 7 7m0-7-7 7" /></svg>
                <span className="sr-only">关闭面板</span>
              </button>
            </div>
          </header>

          <section className="rewrite-top-region" id="rewrite-panel" aria-labelledby="rewrite-panel-title">
            <div className="rewrite-panel-header">
              <div className="rewrite-title-group">
                <h3 id="rewrite-panel-title">改写本文</h3>
                {rewriteJobAttention && <span className={`rewrite-inline-status ${rewriteJobActive ? "active" : "done"}`}><span className={`rewrite-dot ${rewriteJobActive ? "active" : "done"}`} aria-hidden="true" />{rewriteJobActive ? "改写中" : "已完成"}</span>}
                <span className="rewrite-count">已纳入 {markedNotes.length} / {notes.length} 条</span>
              </div>
              <button type="button" className="linklike rewrite-collapse" aria-expanded={!rewriteCollapsed} aria-controls="rewrite-panel-body" onClick={() => setRewriteCollapsed((current) => !current)}>{rewriteCollapsed ? "展开" : "收起"}</button>
            </div>
            {!rewriteCollapsed && (
              <div className="rewrite-panel-body" id="rewrite-panel-body">
                {rewriteJob && (
                  <div className={`rewrite-status ${rewriteJob.status}`} role="status" aria-live="polite">
                    {rewriteJobActive && <span>正在改写本文…</span>}
                    {rewriteJob.status === "done" && (
                      <>
                        <span>改写完成</span>
                        <button type="button" className="secondary" onClick={() => window.location.reload()}>刷新文章</button>
                      </>
                    )}
                    {rewriteJob.status === "failed" && <span>改写失败{rewriteJob.error ? `：${rewriteJob.error}` : ""}</span>}
                    {rewriteJob.status === "cancelled" && <span>改写任务已取消</span>}
                    <a href="/queue/">查看队列</a>
                  </div>
                )}

                <div className="actions rewrite-selection-actions" role="group" aria-label="批量选择纳入改写的笔记">
                  <button type="button" className="linklike" onClick={() => markAll(true)}>全选</button>
                  <button type="button" className="linklike" onClick={markUnresolvedOnly}>仅未解决</button>
                  <button type="button" className="linklike" onClick={() => markAll(false)}>清空</button>
                </div>

                <div className="prompt-chips rewrite-presets" aria-label="常用改写指令">
                  {REWRITE_PRESETS.map((preset) => (
                    <button key={preset} type="button" className="prompt-chip" onClick={() => appendRewritePreset(preset)}>{preset}</button>
                  ))}
                </div>
                <label htmlFor="rewrite-instruction">改写指令</label>
                <textarea
                  id="rewrite-instruction"
                  ref={rewriteInstructionRef}
                  value={rewriteInstruction}
                  onChange={(e) => setRewriteInstruction(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                      e.preventDefault();
                      void submitRewrite();
                    }
                  }}
                  rows={3}
                  placeholder="说明想如何改写；也可以只勾选笔记与问答。"
                  aria-describedby="rewrite-submit-hint"
                />
                <div className="rewrite-options">
                  <label className="check"><input type="checkbox" checked={clearNotes} onChange={(e) => updateClearNotes(e.target.checked)} />改写后清除已纳入笔记</label>
                  <label className="check"><input type="checkbox" checked={clearNotes ? false : markNotesResolved} disabled={clearNotes} onChange={(e) => setMarkNotesResolved(e.target.checked)} />改写后标为已解决</label>
                  {articleRepos.length > 0 && (
                    <label className="check"><input type="checkbox" checked={useDeepWiki} onChange={(e) => setUseDeepWiki(e.target.checked)} />结合仓库源码核对 (DeepWiki)</label>
                  )}
                </div>
                {rewriteError && <p className="error" role="alert">{rewriteError}</p>}
                <div className="actions rewrite-submit-row">
                  <button type="button" disabled={rewriteBusy || rewriteJobActive || (!rewriteInstruction.trim() && markedNotes.length === 0)} aria-busy={rewriteBusy || rewriteJobActive} onClick={() => void submitRewrite()}>{rewriteBusy ? "提交中…" : rewriteJobActive ? "改写进行中…" : rewriteSubmitLabel}</button>
                  <small id="rewrite-submit-hint" className="hint">Ctrl/Cmd + Enter</small>
                </div>
                <p className="hint rewrite-guidance">{REWRITE_GUIDANCE}</p>
              </div>
            )}
          </section>

          <div className="notes-section" id="notes-panel" aria-label="笔记与划线">
              <section className="quick-add" aria-label="新建笔记">
                <div className="composer-mode-row">
                  <div className="segmented-control" role="radiogroup" aria-label="类型">
                    <label className="segmented-choice">
                      <input className="sr-only" type="radio" name="note-kind" checked={kind === "note"} onChange={() => setKind("note")} />
                      <span>笔记</span>
                    </label>
                    <label className="segmented-choice">
                      <input className="sr-only" type="radio" name="note-kind" checked={kind === "question"} onChange={() => setKind("question")} />
                      <span>提问</span>
                    </label>
                  </div>
                  {!selection?.text && (
                    <button
                      type="button"
                      className={`linklike composer-quote-toggle${showQuoteInput || standaloneQuote ? " active" : ""}`}
                      aria-expanded={showQuoteInput || Boolean(standaloneQuote)}
                      onClick={() => {
                        if (showQuoteInput && !standaloneQuote.trim()) setShowQuoteInput(false);
                        else setShowQuoteInput((current) => !current);
                      }}
                    >
                      {showQuoteInput || standaloneQuote ? "收起引用" : "+ 引用片段"}
                    </button>
                  )}
                </div>
                {selection?.text ? (
                  <div className="selection-preview">
                    <blockquote>{selection.text.slice(0, 240)}</blockquote>
                    <div className="selection-preview-actions">
                      <button type="button" className="linklike" disabled={busy} onClick={() => void highlightSidebarSelection()}>划线保存</button>
                      <button type="button" className="linklike" onClick={() => { setSelection(null); setStatus("已清除选区"); }}>清除选区</button>
                    </div>
                  </div>
                ) : (showQuoteInput || standaloneQuote) && (
                  <div className="standalone-quote-field">
                    <label className="sr-only" htmlFor="new-note-quote">引用内容（可选，不绑定正文位置）</label>
                    <textarea
                      id="new-note-quote"
                      className="note-quote-input"
                      value={standaloneQuote}
                      onChange={(e) => setStandaloneQuote(e.target.value)}
                      rows={2}
                      placeholder="粘贴或填写引用片段（可选，不绑定当前选区）…"
                    />
                  </div>
                )}
                <label className="sr-only" htmlFor="new-note-body">{kind === "question" ? "输入问题" : "输入笔记"}</label>
                <textarea
                  id="new-note-body"
                  ref={composerRef}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                      e.preventDefault();
                      void submitNote();
                    }
                  }}
                  rows={2}
                  placeholder={kind === "question" ? "向文章与关联仓库提问…" : "自由记录想法…（也可用 `> 引用` + 换行正文）"}
                  aria-describedby="note-composer-hint"
                />
                <div className="quick-add-actions">
                  <small id="note-composer-hint" className="hint">Ctrl/Cmd + Enter</small>
                  <button type="button" disabled={busy || (!body.trim() && !standaloneQuote.trim())} aria-busy={busy} onClick={() => void submitNote()}>{busy ? "提交中…" : kind === "question" ? "提问" : "保存"}</button>
                </div>
                {error && !editingNoteId && <p className="error" role="alert">{error}</p>}
              </section>

              <section className="note-list" aria-label="全部笔记">
                {notes.length === 0 ? <p className="hint empty-notes">还没有笔记。可直接记自由笔记（支持引用 + 文本），或选中正文划线提问。</p> : notes.map((note) => {
                  const displayBody = noteDisplayBody(note);
                  const editing = editingNoteId === note.id;
                  const mutationBusy = noteMutationId === note.id || editingBusyId === note.id;
                  const statusLabel = noteStatusLabel(note.status);
                  const followupOpen = expandedFollowupId === note.id;
                  return (
                  <article
                    key={note.id}
                    className={`note ${note.kind}`}
                    data-note-id={note.id}
                    data-active={activeNoteId === note.id ? "true" : undefined}
                    tabIndex={-1}
                    aria-busy={mutationBusy}
                  >
                    <header>
                      <div className="note-heading">
                        <strong>{note.kind === "question" ? "问题" : "笔记"}</strong>
                        {statusLabel && <span className={`status-badge ${note.status}`}>{statusLabel}</span>}
                      </div>
                      <label className="check rewrite-mark"><input type="checkbox" checked={Boolean(rewriteMarks[note.id])} onChange={(e) => setRewriteMarks((current) => ({ ...current, [note.id]: e.target.checked }))} />纳入改写</label>
                    </header>
                    {note.quoteExact && <blockquote>{note.quoteExact}</blockquote>}
                    {editing ? (
                      <div className="note-editor" aria-busy={editingBusyId === note.id}>
                        <label className="sr-only" htmlFor={`edit-note-${note.id}`}>编辑{note.kind === "question" ? "问题" : "笔记"}</label>
                        <textarea
                          id={`edit-note-${note.id}`}
                          ref={editTextareaRef}
                          value={editingBody}
                          onChange={(e) => setEditingBody(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                              e.preventDefault();
                              void saveEdit(note);
                            } else if (e.key === "Escape") {
                              e.preventDefault();
                              e.stopPropagation();
                              cancelEdit(note);
                            }
                          }}
                          rows={5}
                          placeholder={note.quoteExact ? "在保留上方摘录的同时补充你的评论…" : "编辑笔记或问题…"}
                          aria-describedby={`edit-note-hint-${note.id}`}
                          disabled={editingBusyId === note.id}
                        />
                        <small id={`edit-note-hint-${note.id}`} className="hint">按 Ctrl/Cmd + Enter 保存，Esc 仅取消编辑{note.quoteExact ? "；上方摘录会保留" : ""}</small>
                        {editError && <p className="error" role="alert">{editError}</p>}
                        <div className="actions note-editor-actions">
                          <button type="button" disabled={editingBusyId === note.id || !editingBody.trim()} aria-busy={editingBusyId === note.id} onClick={() => void saveEdit(note)}>{editingBusyId === note.id ? "保存中…" : "保存"}</button>
                          <button type="button" className="secondary" disabled={editingBusyId === note.id} onClick={() => cancelEdit(note)}>取消</button>
                        </div>
                      </div>
                    ) : displayBody && <p>{displayBody}</p>}
                    {noteReplies(note.id).map((reply) => (
                      <div key={reply.id} className={`reply ${reply.author}`}>
                        <strong>{reply.author === "user" ? "你" : "AI"}</strong>
                        <p>{reply.body}</p>
                        {reply.sourcesJson && (() => {
                          try {
                            const sources = JSON.parse(reply.sourcesJson) as Array<{ label?: string; url?: string }>;
                            return sources.length > 0 ? <ul className="sources">{sources.map((src, i) => { const safe = src.url && /^https:\/\//i.test(src.url) ? src.url : undefined; return <li key={i}>{safe ? <a href={safe}>{src.label ?? safe}</a> : src.label ?? src.url}</li>; })}</ul> : null;
                          } catch { return null; }
                        })()}
                      </div>
                    ))}
                    <div className="actions note-actions">
                      {locatedIds.has(note.id) && <button type="button" className="linklike" aria-label={`定位到笔记：${noteExcerpt(note)}`} onClick={() => scrollToNote(note)}>定位</button>}
                      <button type="button" className="linklike" ref={(element) => {
                        if (element) editButtonRefs.current.set(note.id, element);
                        else editButtonRefs.current.delete(note.id);
                      }} disabled={mutationBusy} aria-label={`编辑笔记：${noteExcerpt(note)}`} onClick={() => startEdit(note)}>编辑</button>
                      {note.kind === "question" && (
                        <button
                          type="button"
                          className="linklike"
                          ref={(element) => {
                            if (element) followupButtonRefs.current.set(note.id, element);
                            else followupButtonRefs.current.delete(note.id);
                          }}
                          aria-expanded={followupOpen}
                          aria-controls={`followup-${note.id}`}
                          aria-label={`追问：${noteExcerpt(note)}`}
                          onClick={() => followupOpen ? closeFollowup(note.id) : setExpandedFollowupId(note.id)}
                        >追问</button>
                      )}
                      {note.status !== "resolved" ? (
                        <button type="button" className="linklike" disabled={mutationBusy} aria-busy={noteMutationId === note.id} aria-label={`标记已解决：${noteExcerpt(note)}`} onClick={() => void toggleResolved(note)}>标为已解决</button>
                      ) : (
                        <button type="button" className="linklike" disabled={mutationBusy} aria-busy={noteMutationId === note.id} aria-label={`重新打开：${noteExcerpt(note)}`} onClick={() => void toggleResolved(note)}>重开</button>
                      )}
                      {note.kind === "question" && <button type="button" className="linklike" aria-label={`升格为主题：${noteExcerpt(note)}`} onClick={() => void promote(note)}>升格为主题</button>}
                      {confirmDeleteNoteId === note.id ? (
                        <>
                          <button type="button" className="linklike danger" disabled={mutationBusy} aria-busy={noteMutationId === note.id} aria-label={`确认删除笔记：${noteExcerpt(note)}`} onClick={() => void removeNote(note)}>{noteMutationId === note.id ? "删除中…" : "确认删除"}</button>
                          <button
                            ref={cancelDeleteRef}
                            type="button"
                            className="linklike"
                            disabled={noteMutationId === note.id}
                            aria-label={`取消删除笔记：${noteExcerpt(note)}`}
                            onClick={() => cancelDeleteNote(note.id)}
                            onKeyDown={(event) => {
                              if (event.key !== "Escape") return;
                              event.preventDefault();
                              event.stopPropagation();
                              cancelDeleteNote(note.id);
                            }}
                          >取消</button>
                        </>
                      ) : (
                        <button
                          ref={(element) => {
                            if (element) deleteButtonRefs.current.set(note.id, element);
                            else deleteButtonRefs.current.delete(note.id);
                          }}
                          type="button"
                          className="linklike danger"
                          disabled={mutationBusy}
                          aria-label={`删除笔记：${noteExcerpt(note)}`}
                          onClick={() => {
                            setError("");
                            setConfirmDeleteNoteId(note.id);
                          }}
                        >删除</button>
                      )}
                    </div>
                    {note.kind === "question" && followupOpen && (
                      <div className="followup" id={`followup-${note.id}`}>
                        <label className="sr-only" htmlFor={`followup-input-${note.id}`}>追问或补充约束</label>
                        <textarea
                          id={`followup-input-${note.id}`}
                          ref={followupTextareaRef}
                          rows={2}
                          placeholder="追问或补充约束…"
                          aria-describedby={`followup-hint-${note.id}`}
                          disabled={pendingNoteId === note.id}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                              e.preventDefault();
                              void followUp(note, e.currentTarget);
                            } else if (e.key === "Escape") {
                              e.preventDefault();
                              e.stopPropagation();
                              closeFollowup(note.id);
                            }
                          }}
                        />
                        <small id={`followup-hint-${note.id}`} className="hint">Ctrl/Cmd + Enter 发送</small>
                        <div className="actions followup-actions">
                          <button type="button" disabled={pendingNoteId === note.id} aria-busy={pendingNoteId === note.id} onClick={(e) => {
                            const textarea = e.currentTarget.closest(".followup")?.querySelector("textarea");
                            if (textarea instanceof HTMLTextAreaElement) void followUp(note, textarea);
                          }}>{pendingNoteId === note.id ? "发送中…" : "发送"}</button>
                          <button type="button" className="secondary" disabled={pendingNoteId === note.id} aria-busy={pendingNoteId === note.id} onClick={() => void regenerate(note)}>重新生成</button>
                          <button type="button" className="linklike" disabled={pendingNoteId === note.id} onClick={() => closeFollowup(note.id)}>取消</button>
                        </div>
                      </div>
                    )}
                  </article>
                  );
                })}
              </section>

          </div>
        </aside>
      )}
    </div>
  );
}
