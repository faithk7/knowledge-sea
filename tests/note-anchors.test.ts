// @vitest-environment happy-dom

import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { captureSelectionAnchor, deriveNoteAnchor, sortNotes, type NoteAnchor } from "../src/components/article-anchors";
import { migrate } from "../src/lib/db";
import * as database from "../src/lib/db";
import type { Article } from "../src/lib/content/load";
import type { Note } from "../src/lib/store/types";
import { ArticleStore } from "../src/lib/store/articles";
import { StateStore } from "../src/lib/store/state";
import { POST as createNote } from "../src/app/api/articles/[slug]/notes/route.local";
import { POST as reanchorNote } from "../src/app/api/notes/[id]/reanchor/route.local";
import { POST as commentaryNote } from "../src/app/api/notes/[id]/commentary/route.local";
import { QueueStore } from "../src/lib/store/queue";

function note(overrides: Partial<Note>): Note {
  return {
    id: "n1",
    slug: "article",
    kind: "note",
    status: "open",
    blockId: null,
    quoteExact: null,
    quotePrefix: null,
    quoteSuffix: null,
    quoteRaw: null,
    snippetKind: null,
    snippetLanguage: null,
    blockIndex: null,
    anchorSection: null,
    anchorArticleUpdatedAt: null,
    body: "笔记",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function article(markdown: string): Article {
  return {
    slug: "article", title: "文章", summary: "", topics: [], tags: [], language: "zh", publishedAt: "2026-01-01", recommended: false,
    related: [], updatedAt: "2026-01-03", html: "", markdown, plainText: markdown, headings: [],
  };
}

function dbStore() {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  vi.spyOn(database, "getDb").mockReturnValue(db);
  return { db, state: new StateStore(db) };
}

function mutation(payload: unknown) {
  return new Request("http://local/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-knowledge-sea-mutation": "1" },
    body: JSON.stringify(payload),
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("article anchor derivation and sorting", () => {
  it("never falls back to a stale blockId when the quote no longer matches", () => {
    const root = document.createElement("div");
    root.innerHTML = '<p data-block-id="b-current">现在的正文</p>';
    const detached = deriveNoteAnchor(note({ blockId: "b-current", quoteExact: "旧正文" }), root as HTMLElement);
    expect(detached).toMatchObject({ state: "detached", block: null });
    const free = deriveNoteAnchor(note({}), root as HTMLElement);
    expect(free.state).toBe("free");
  });

  it("prefers the stored blockId among repeated quote candidates", () => {
    const root = document.createElement("div");
    root.innerHTML = '<p data-block-id="first">重复</p><p data-block-id="second">重复</p>';
    const anchor = deriveNoteAnchor(note({ blockId: "second", quoteExact: "重复" }), root as HTMLElement);
    expect(anchor.state).toBe("anchored");
    expect(anchor.block?.getAttribute("data-block-id")).toBe("second");
    expect(anchor.uniqueCandidate).toBe(false);
  });

  it("does not guess one block when a repeated quote has no stored blockId tiebreak", () => {
    const root = document.createElement("div");
    root.innerHTML = '<p data-block-id="first">重复</p><p data-block-id="second">重复</p>';
    const anchor = deriveNoteAnchor(note({ quoteExact: "重复" }), root as HTMLElement);
    expect(anchor).toMatchObject({ state: "detached", block: null, uniqueCandidate: false });
  });

  it("captures code selections with raw newlines, indentation, language and block index", () => {
    const root = document.createElement("div");
    const source = 'function demo() {\n  return "ok";\n}';
    root.innerHTML = `<pre data-block-id="code"><code class="language-ts">${source}</code></pre><p data-block-id="next">下一段</p>`;
    document.body.appendChild(root);
    const code = root.querySelector("code")!;
    const range = document.createRange();
    range.selectNodeContents(code);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const anchor = captureSelectionAnchor(root as HTMLElement, selection)!;
    expect(anchor).toMatchObject({ blockId: "code", snippetKind: "code", snippetLanguage: "ts", blockIndex: 0, quoteRaw: source });
    expect(anchor.quoteExact).toBe('function demo() { return "ok"; }');
  });

  it("sorts reading order before detached historical notes and free notes", () => {
    const anchoredLate = note({ id: "late", blockIndex: 2, quoteExact: "x" });
    const anchoredEarly = note({ id: "early", blockIndex: 0, quoteExact: "x" });
    const detached = note({ id: "detached", blockIndex: 1, quoteExact: "old" });
    const free = note({ id: "free" });
    const anchor = (state: NoteAnchor["state"], blockIndex: number | null): NoteAnchor => ({ state, block: null, blockIndex, quoteOffset: null, uniqueCandidate: true });
    const anchors = new Map([
      ["late", anchor("anchored", 2)],
      ["early", anchor("anchored", 0)],
      ["detached", anchor("detached", 1)],
      ["free", anchor("free", null)],
    ]);
    expect(sortNotes([free, detached, anchoredLate, anchoredEarly], anchors, "reading").map((item) => item.id)).toEqual(["early", "late", "detached", "free"]);
  });
});

describe("note metadata API and reanchor", () => {
  it("round-trips migration 0004 metadata through the store", () => {
    const { state } = dbStore();
    const created = state.createNote({
      slug: "article", kind: "note", body: "代码笔记", quoteRaw: "const x = 1;\n", quoteExact: "const x = 1;", snippetKind: "code", snippetLanguage: "ts", blockIndex: 3, anchorSection: "机制", anchorArticleUpdatedAt: "2026-01-03",
    });
    expect(created).toMatchObject({ quoteRaw: "const x = 1;\n", snippetKind: "code", snippetLanguage: "ts", blockIndex: 3, anchorSection: "机制" });
    expect(state.getNote(created.id)).toMatchObject({ snippetKind: "code", blockIndex: 3 });
  });

  it("accepts an unknown blockId when quote text exists but rejects it without any quote", async () => {
    dbStore();
    vi.spyOn(ArticleStore.prototype, "getArticle").mockResolvedValue(article("## 机制\n\n当前正文"));
    const accepted = await createNote(mutation({ kind: "note", body: "旧页面笔记", blockId: "stale", quoteExact: "旧正文", quoteRaw: "旧正文", snippetKind: "paragraph" }), { params: Promise.resolve({ slug: "article" }) });
    expect(accepted.status).toBe(201);
    const acceptedData = await accepted.json();
    expect(acceptedData.note).toMatchObject({ blockId: "stale", quoteRaw: "旧正文", anchorSection: null, anchorArticleUpdatedAt: "2026-01-03" });
    const rejected = await createNote(mutation({ kind: "note", body: "无引用", blockId: "missing" }), { params: Promise.resolve({ slug: "article" }) });
    expect(rejected.status).toBe(400);
  });

  it("populates section, article version and derived block index for a valid block", async () => {
    dbStore();
    vi.spyOn(ArticleStore.prototype, "getArticle").mockResolvedValue(article("## 机制\n\n第一段\n\n第二段"));
    const { extractBlocks } = await import("../src/lib/content/blocks");
    const block = extractBlocks("## 机制\n\n第一段\n\n第二段").find((item) => item.text === "第二段")!;
    const response = await createNote(mutation({ kind: "note", body: "有效锚点", blockId: block.id, quoteExact: "第二段" }), { params: Promise.resolve({ slug: "article" }) });
    expect(response.status).toBe(201);
    expect((await response.json()).note).toMatchObject({ anchorSection: "机制", anchorArticleUpdatedAt: "2026-01-03", blockIndex: 2 });
  });

  it("queues code commentary with a stable idempotency key and queued note status", async () => {
    const { db, state } = dbStore();
    const note = state.createNote({ slug: "article", kind: "note", body: "解释代码", quoteExact: "const x = 1;", snippetKind: "code" });
    const response = await commentaryNote(mutation({}), { params: Promise.resolve({ id: note.id }) });
    expect(response.status).toBe(202);
    const data = await response.json();
    expect(JSON.parse(data.job.payloadJson)).toEqual({ noteId: note.id, mode: "code_commentary" });
    expect(state.getNote(note.id)?.status).toBe("queued");
    const duplicate = await commentaryNote(mutation({}), { params: Promise.resolve({ id: note.id }) });
    expect(duplicate.status).toBe(200);
    expect((await duplicate.json()).deduplicated).toBe(true);
    expect(new QueueStore(db).listJobs()).toHaveLength(1);
  });

  it("reanchors only a unique quote match and reports missing or ambiguous matches", async () => {
    const { state } = dbStore();
    const original = "alpha 重复 omega";
    const current = "## 新章节\n\nbefore alpha 重复 omega after";
    vi.spyOn(ArticleStore.prototype, "getArticle").mockResolvedValue(article(current));
    const created = state.createNote({ slug: "article", kind: "note", body: "重锚", blockId: "stale", quoteExact: "alpha 重复 omega", quotePrefix: "before ", quoteSuffix: " after" });
    const ok = await reanchorNote(mutation({}), { params: Promise.resolve({ id: created.id }) });
    expect(ok.status).toBe(200);
    const updated = (await ok.json()).note as Note;
    expect(updated.blockId).not.toBe("stale");
    expect(updated.anchorSection).toBe("新章节");
    expect(updated.quoteExact).toBe("alpha 重复 omega");

    vi.mocked(ArticleStore.prototype.getArticle).mockResolvedValue(article("alpha 重复 omega\n\nalpha 重复 omega"));
    const ambiguous = await reanchorNote(mutation({}), { params: Promise.resolve({ id: created.id }) });
    expect(ambiguous.status).toBe(409);
    vi.mocked(ArticleStore.prototype.getArticle).mockResolvedValue(article("完全不同的正文"));
    const missing = await reanchorNote(mutation({}), { params: Promise.resolve({ id: created.id }) });
    expect(missing.status).toBe(409);
    expect(state.getNote(created.id)?.quoteExact).toBe("alpha 重复 omega");
    expect(original).toContain("重复");
  });
});
