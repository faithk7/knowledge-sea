// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { ArticleToc } from "../src/components/ArticleToc";
import { renderArticleDiagrams } from "../src/components/article-diagrams";
import { ArticleWorkbench, computeBubblePosition } from "../src/components/ArticleWorkbench";
import { SearchForm } from "../src/components/SearchForm";
import { StarButton } from "../src/components/StarButton";
import type { Query } from "../src/lib/search";
import type { Note, NoteReply } from "../src/lib/store/types";

const query: Query = { q: "agent", topics: ["agents"], tags: [], starred: false, includeNotes: false, page: 1 };
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function nextFrame() {
  if (typeof requestAnimationFrame === "function") {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
  }
  await flush();
}

async function renderWorkbench() {
  vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
  vi.stubGlobal("fetch", vi.fn(async () => ({
    ok: true,
    json: async () => ({ notes: [], replies: [] }),
  })));
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<ArticleWorkbench slug="article" html="<p data-block-id=&quot;b&quot;>正文第一段用于验证浮动操作。</p>" />);
    await flush();
  });
  mounted.push({ root, container });
  return container;
}

function noteFixture(overrides: Partial<Note>): Note {
  return {
    id: "n-highlight",
    slug: "article",
    kind: "note",
    status: "open",
    blockId: "b",
    quoteExact: "关键短语",
    quotePrefix: null,
    quoteSuffix: null,
    quoteRaw: null,
    snippetKind: null,
    snippetLanguage: null,
    blockIndex: null,
    anchorSection: null,
    anchorArticleUpdatedAt: null,
    body: "划线：关键短语",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

async function renderWorkbenchWithNotes(notes: Note[], html: string, replies: NoteReply[] = []) {
  vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
  const storedNotes = [...notes];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.includes("/api/articles/article/notes/") && method === "GET") {
      return { ok: true, json: async () => ({ notes: storedNotes, replies }) };
    }
    if (url.includes("/api/articles/article/notes/") && method === "POST") {
      const payload = JSON.parse(String(init?.body)) as Partial<Note>;
      const note = noteFixture({ id: `created-${storedNotes.length}`, ...payload, blockId: payload.blockId ?? null });
      storedNotes.push(note);
      return { ok: true, json: async () => ({ note }) };
    }
    return { ok: true, json: async () => ({}) };
  });
  vi.stubGlobal("fetch", fetchMock);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<ArticleWorkbench slug="article" html={html} />);
    await flush();
    await flush();
  });
  const mountedItem = { root, container };
  mounted.push(mountedItem);
  const unmount = async () => {
    const index = mounted.indexOf(mountedItem);
    if (index >= 0) mounted.splice(index, 1);
    await act(async () => {
      root.unmount();
      await flush();
    });
  };
  return { container, unmount, fetchMock };
}

async function selectParagraphText(container: HTMLElement) {
  const block = container.querySelector("[data-block-id]");
  const textNode = [...(block?.childNodes ?? [])].find((node) => node.nodeType === Node.TEXT_NODE);
  if (!(textNode instanceof Text)) throw new Error("missing text fixture");
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue({
    left: 120, top: 180, width: 96, height: 22, right: 216, bottom: 202, x: 120, y: 180, toJSON: () => ({}),
  } as DOMRect);
  const range = document.createRange();
  range.setStart(textNode, 2);
  range.setEnd(textNode, 10);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  await act(async () => {
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    await flush();
  });
}

afterEach(async () => {
  while (mounted.length > 0) {
    const item = mounted.pop()!;
    await act(async () => {
      item.root.unmount();
      await flush();
    });
    item.container.remove();
  }
  document.body.innerHTML = "";
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("accessibility markup", () => {
  it("opens a captioned diagram, zooms, fits and disposes the viewer on navigation", async () => {
    vi.spyOn(HTMLIFrameElement.prototype, "srcdoc", "set").mockImplementation(function (this: HTMLIFrameElement) {
      this.setAttribute("srcdoc", "<body></body>");
    });
    vi.spyOn(HTMLImageElement.prototype, "decode").mockResolvedValue();
    const root = document.createElement("div");
    root.innerHTML = '<pre><code class="language-mermaid">classDiagram\naccTitle: 存储接口\nclass Store</code></pre>';
    document.body.append(root);
    const dispose = renderArticleDiagrams(root)!;
    const frame = document.querySelector<HTMLIFrameElement>(".diagram-renderer")!;
    const send = (data: object) => window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow, origin: "null", data,
    }));
    const post = vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(() => {});
    send({ type: "mermaid-renderer-ready" });
    const { renderId } = post.mock.calls[0]![0] as { renderId: number };
    send({ type: "mermaid-diagram", renderId, index: 0, svg: "<svg/>" });
    await flush();
    const open = root.querySelector("button")!;
    expect(open.textContent).toBe("图 1 · 存储接口");
    open.click();
    const dialog = document.querySelector("dialog")!;
    expect(dialog.open).toBe(true);
    expect(dialog.getAttribute("aria-label")).toBe(open.textContent);
    dialog.querySelector<HTMLButtonElement>('[aria-label="放大"]')!.click();
    expect(dialog.querySelector("output")?.value).toBe("125%");
    dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "0" }));
    expect(dialog.querySelector("output")?.value).toBe("100%");
    dispose();
    await flush();
    expect(dialog.isConnected).toBe(false);
    expect(root.querySelector("code")?.hidden).toBe(false);
    expect(root.querySelector("button")).toBeNull();
  });

  it("connects the page search input to its filter hint and leaves slash to the header", () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    const html = renderToStaticMarkup(<SearchForm query={query} topics={[{ id: "agents", label: "Agents" }]} tags={[]} />);
    expect(html).toContain('<label for="q">');
    expect(html).not.toContain('aria-keyshortcuts="/"');
    expect(html).toContain('aria-describedby="search-filter-hint"');
    expect(html).toContain('id="search-filter-hint"');
    expect(html).toContain('role="search"');
  });

  it("keeps the workbench toggle linked to the notes region and announces status politely", () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    const html = renderToStaticMarkup(<ArticleWorkbench slug="article" html="<p data-block-id=&quot;b&quot;>正文</p>" />);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-controls="note-drawer"');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
  });

  it("exposes star state without reading the decorative glyph", () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    const html = renderToStaticMarkup(<StarButton slug="article" initial />);
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('aria-busy="false"');
    expect(html).toContain('aria-label="取消星标（当前已星标）"');
    expect(html).toContain('<span aria-hidden="true">★</span>');
  });
});

it("follows the current article heading inside the table of contents without moving focus", async () => {
  const headings = [
    { id: "section-first", text: "First", depth: 2 },
    { id: "section-second", text: "Second", depth: 3 },
  ];
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  await act(async () => {
    root.render(
      <article>
        <ArticleToc language="en" headings={headings} />
        <h2 id="section-first">First</h2>
        <h3 id="section-second">Second</h3>
      </article>,
    );
  });
  const toc = container.querySelector("nav")!;
  const first = toc.querySelector<HTMLAnchorElement>('a[href="#section-first"]')!;
  const second = toc.querySelector<HTMLAnchorElement>('a[href="#section-second"]')!;
  const secondHeading = vi.spyOn(container.querySelector("h3")!, "getBoundingClientRect");
  vi.spyOn(toc, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 200, 100));
  vi.spyOn(toc, "clientHeight", "get").mockReturnValue(100);
  vi.spyOn(first, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 110 - toc.scrollTop, 180, 25));
  vi.spyOn(second, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 240 - toc.scrollTop, 180, 25));
  first.focus();

  for (const [offset, current, scrollTop] of [[400, first, 0], [0, second, 65], [400, first, 10]] as const) {
    secondHeading.mockReturnValue(new DOMRect(0, offset, 400, 24));
    await act(async () => {
      window.dispatchEvent(new Event("scroll"));
      await nextFrame();
    });
    expect(toc.querySelector('[aria-current="location"]')).toBe(current);
    expect(toc.scrollTop).toBe(scrollTop);
  }
  expect(document.activeElement).toBe(first);
});

describe("inline note highlights", () => {
  it("preserves editorial emphasis under personal notes", async () => {
    const note = noteFixture({ quoteExact: "关键短语" });
    const { container, unmount } = await renderWorkbenchWithNotes([note], '<p data-block-id="b">这里有<span data-emphasis="key">关键短语</span>。</p>');
    const key = container.querySelector('[data-emphasis="key"]')!;
    expect(key.querySelector("mark.note-highlight")?.textContent).toBe("关键短语");
    await unmount();
    expect(key.innerHTML).toBe("关键短语");
  });

  it("wraps the quoted text in an interactive mark and never renders the 笔 marker", async () => {
    const note = noteFixture({
      quoteExact: "关键短语",
      quotePrefix: "这里有 ",
      quoteSuffix: " 需要理解。",
    });
    const { container } = await renderWorkbenchWithNotes([note], '<p data-block-id="b">这里有 关键短语 需要理解。</p>');
    const mark = container.querySelector<HTMLElement>(".prose mark.note-highlight");
    expect(mark).not.toBeNull();
    expect(mark?.textContent).toBe("关键短语");
    expect(mark?.dataset.noteId).toBe(note.id);
    expect(mark?.dataset.noteKind).toBe("note");
    expect(mark?.getAttribute("role")).toBe("button");
    expect(mark?.tabIndex).toBe(0);
    expect(mark?.title).toBe(note.body);
    expect(mark?.getAttribute("aria-label")).toBe(`打开笔记：${note.body}`);
    expect(container.querySelector(".note-marker")).toBeNull();
    expect(container.querySelector(".prose")?.textContent).not.toContain("笔");
  });

  it("highlights questions inline with the question style instead of a fallback marker", async () => {
    const question = noteFixture({
      id: "q1",
      kind: "question",
      quoteExact: "关键短语",
      body: "为什么这里成立？",
    });
    const { container } = await renderWorkbenchWithNotes([question], '<p data-block-id="b">这里有 关键短语 需要理解。</p>');
    const mark = container.querySelector<HTMLElement>("mark.note-highlight.question");
    expect(mark?.textContent).toBe("关键短语");
    expect(mark?.getAttribute("aria-label")).toContain("打开问题：");
    expect(container.querySelector(".note-marker")).toBeNull();
  });

  it("wraps matches across inline code and strong elements, then unwraps cleanly on unmount", async () => {
    const note = noteFixture({ quoteExact: "alpha 然后 beta" });
    const html = '<p data-block-id="b">先说 <code>alpha</code> 然后 <strong>beta</strong> 结尾</p>';
    const { container, unmount } = await renderWorkbenchWithNotes([note], html);
    const block = container.querySelector("[data-block-id='b']");
    const marks = [...container.querySelectorAll<HTMLElement>("mark.note-highlight")];
    expect(marks.length).toBe(3);
    expect(marks[0]?.tabIndex).toBe(0);
    expect(marks.slice(1).every((mark) => mark.tabIndex === -1)).toBe(true);
    expect(block?.querySelector("code > mark.note-highlight")?.textContent).toBe("alpha");
    expect(block?.querySelector("strong > mark.note-highlight")?.textContent).toBe("beta");
    expect(marks.some((mark) => mark.textContent === " 然后 ")).toBe(true);
    expect(block?.querySelector("code")).not.toBeNull();
    expect(block?.querySelector("strong")).not.toBeNull();

    await unmount();
    expect(container.querySelector("mark.note-highlight")).toBeNull();
    expect(block?.textContent).toBe("先说 alpha 然后 beta 结尾");
  });

  it("opens the notes tab from mouse and keyboard activation and targets the matching card", async () => {
    const note = noteFixture({ body: "已有笔记" });
    const { container } = await renderWorkbenchWithNotes([note], '<p data-block-id="b">这里有 关键短语 需要理解。</p>');
    const mark = container.querySelector<HTMLElement>("mark.note-highlight")!;
    await act(async () => {
      mark.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await nextFrame();
    });
    expect(container.querySelector("#note-drawer")).not.toBeNull();
    expect(container.querySelector("#notes-panel")).not.toBeNull();
    expect(container.querySelector("#rewrite-panel")).not.toBeNull();
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    const card = container.querySelector<HTMLElement>(`article.note[data-note-id="${note.id}"]`)!;
    expect(card.dataset.active).toBe("true");
    expect(document.activeElement).toBe(card);

    await act(async () => {
      [...container.querySelectorAll<HTMLButtonElement>("#note-drawer button")].find((button) => button.textContent === "关闭面板")?.click();
      await flush();
    });
    expect(container.querySelector("#note-drawer")).toBeNull();

    await act(async () => {
      mark.click();
      await nextFrame();
    });
    expect(container.querySelector("#note-drawer")).not.toBeNull();
    expect(container.querySelector<HTMLElement>(`article.note[data-note-id="${note.id}"]`)?.dataset.active).toBe("true");
  });

  it("uses quote prefix and suffix to highlight the correct repeated occurrence", async () => {
    const note = noteFixture({
      quoteExact: "重复",
      quotePrefix: "alpha 重复 中间 ",
      quoteSuffix: " omega",
    });
    const { container } = await renderWorkbenchWithNotes([note], '<p data-block-id="b">alpha 重复 中间 重复 omega</p>');
    const marks = [...container.querySelectorAll<HTMLElement>("mark.note-highlight")];
    expect(marks.length).toBe(1);
    const mark = marks[0]!;
    expect(mark.previousSibling?.textContent?.endsWith("中间 ")).toBe(true);
    expect(mark.nextSibling?.textContent?.startsWith(" omega")).toBe(true);
  });

  it("keeps overlapping highlights and normalized whitespace matches intact", async () => {
    const first = noteFixture({ id: "n-overlap-a", quoteExact: "cdef" });
    const second = noteFixture({ id: "n-overlap-b", quoteExact: "defg" });
    const whitespace = noteFixture({ id: "n-space", blockId: "w", quoteExact: "需要 理解" });
    const { container } = await renderWorkbenchWithNotes(
      [first, second, whitespace],
      '<p data-block-id="b">abcdefgh</p><p data-block-id="w">alpha 需要\n   理解 omega</p>',
    );
    const block = container.querySelector("[data-block-id='b']");
    expect(container.querySelector('mark[data-note-id="n-overlap-a"]')).not.toBeNull();
    expect(container.querySelector('mark[data-note-id="n-overlap-b"]')).not.toBeNull();
    const clone = block?.cloneNode(true) as Element;
    clone.querySelectorAll("button").forEach((button) => button.remove());
    expect(clone.textContent).toBe("abcdefgh");
    const whitespaceMark = container.querySelector<HTMLElement>('mark[data-note-id="n-space"]');
    expect(whitespaceMark?.textContent?.replace(/\s+/g, " ").trim()).toBe("需要 理解");
  });

  it("captures prefix and suffix for the actual repeated selection before saving a highlight", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    const storedNotes: Note[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (String(input).includes("/api/articles/article/notes/") && method === "POST") {
        const payload = JSON.parse(String(init?.body)) as Partial<Note>;
        const note = noteFixture({ id: "created", ...payload, blockId: payload.blockId ?? null });
        storedNotes.push(note);
        return { ok: true, json: async () => ({ note }) };
      }
      return { ok: true, json: async () => ({ notes: storedNotes, replies: [] }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<ArticleWorkbench slug="article" html='<p data-block-id="b">alpha 重复 中间 重复 omega</p>' />);
      await flush();
    });
    mounted.push({ root, container });

    const textNode = container.querySelector("[data-block-id='b']")?.firstChild;
    expect(textNode).toBeInstanceOf(Text);
    const text = (textNode as Text).data;
    const first = text.indexOf("重复");
    const start = text.indexOf("重复", first + 1);
    vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue({
      left: 120, top: 180, width: 40, height: 22, right: 160, bottom: 202, x: 120, y: 180, toJSON: () => ({}),
    } as DOMRect);
    const range = document.createRange();
    range.setStart(textNode as Text, start);
    range.setEnd(textNode as Text, start + "重复".length);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    await act(async () => {
      document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      await flush();
    });
    const highlightButton = [...container.querySelectorAll<HTMLButtonElement>('[role="toolbar"] button')]
      .find((button) => button.textContent?.includes("划线"))!;
    await act(async () => {
      highlightButton.click();
      await flush();
    });
    const post = fetchMock.mock.calls.find(([url, init]) => String(url).includes("/api/articles/article/notes/") && init?.method === "POST");
    expect(post).toBeDefined();
    expect(JSON.parse(String(post?.[1]?.body))).toMatchObject({
      blockId: "b",
      quoteExact: "重复",
      quotePrefix: "alpha 重复 中间 ",
      quoteSuffix: " omega",
    });
    await act(async () => {
      await flush();
    });
    expect(container.querySelector(".rewrite-trigger")?.textContent).toContain("改写");
    expect(container.querySelector(".rewrite-count-pill")?.textContent).toBe("1");
  });
});

describe("floating selection bubble", () => {
  it("clamps horizontal overflow and flips above only when needed", () => {
    const bubble = { width: 280, height: 80 };
    const viewport = { width: 390, height: 700 };
    const rightEdge = computeBubblePosition({ left: 350, top: 500, width: 30, height: 20 }, viewport, bubble);
    expect(rightEdge.left).toBe(98);
    expect(rightEdge.placement).toBe("below");
    expect(rightEdge.caretLeft).toBe(262);
    const nearBottom = computeBubblePosition({ left: 80, top: 650, width: 120, height: 20 }, viewport, bubble);
    expect(nearBottom.placement).toBe("above");
    expect(nearBottom.top).toBe(560);
  });

  it("shows an labelled action toolbar after selecting prose instead of opening the drawer", async () => {
    const container = await renderWorkbench();
    await selectParagraphText(container);
    const toolbar = container.querySelector('[role="toolbar"]');
    expect(toolbar?.getAttribute("aria-label")).toBe("选区快捷操作");
    expect(container.querySelector<HTMLElement>(".selection-bubble")?.style.visibility).toBe("visible");
    expect(toolbar?.textContent).toContain("复制");
    expect(toolbar?.textContent).toContain("划线");
    expect(toolbar?.textContent).toContain("写笔记");
    expect(toolbar?.textContent).toContain("AI 提问");
    expect(container.querySelector("#note-drawer")).toBeNull();
  });

  it("opens the same bubble from a paragraph anchor action", async () => {
    const container = await renderWorkbench();
    const action = container.querySelector<HTMLButtonElement>(".block-anchor-action");
    expect(action).not.toBeNull();
    await act(async () => {
      action?.click();
      await flush();
    });
    expect(container.querySelector('[role="toolbar"]')).not.toBeNull();
    expect(container.querySelector("#note-drawer")).toBeNull();
  });

  it("expands into a focusable composer and Escape returns to the toolbar before dismissal", async () => {
    const container = await renderWorkbench();
    await selectParagraphText(container);
    const writeButton = [...container.querySelectorAll<HTMLButtonElement>('[role="toolbar"] button')]
      .find((button) => button.textContent?.includes("写笔记"));
    expect(writeButton).toBeDefined();
    await act(async () => {
      writeButton?.click();
      await flush();
    });
    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog?.getAttribute("aria-label")).toBe("写笔记");
    const textarea = container.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea');
    expect(textarea?.getAttribute("aria-label")).toBe("输入笔记");
    expect(document.activeElement).toBe(textarea);

    await act(async () => {
      textarea?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await flush();
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(container.querySelector('[role="toolbar"]')).not.toBeNull();

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await flush();
    });
    expect(container.querySelector('[role="toolbar"]')).toBeNull();
  });
});

describe("simplified drawer interactions", () => {
  it("switches the full-screen workspace without losing the selected notes", async () => {
    const note = noteFixture({ id: "n-tabs" });
    const { container } = await renderWorkbenchWithNotes([note], '<p data-block-id="b">这里有 关键短语 需要理解。</p>');
    const click = async (selector: string) => {
      await act(async () => { container.querySelector<HTMLButtonElement>(selector)!.click(); await nextFrame(); });
    };
    await click(".drawer-toggle");
    expect(container.querySelector("dialog[open]")).not.toBeNull();
    const rewritePanel = container.querySelector<HTMLElement>("#rewrite-panel")!;
    const notesPanel = container.querySelector<HTMLElement>("#notes-panel")!;
    expect(rewritePanel.hidden).toBe(true);
    expect(notesPanel.hidden).toBe(false);
    await click('[aria-controls="rewrite-panel"]');
    expect(rewritePanel.hidden).toBe(false);
    expect(notesPanel.hidden).toBe(true);
    expect(rewritePanel.textContent).toContain("已纳入 1 / 1 条");
    await click(".rewrite-list input");
    expect(rewritePanel.textContent).toContain("已纳入 0 / 1 条");
    await click('[aria-controls="notes-panel"]');
    expect(notesPanel.querySelector<HTMLInputElement>(".rewrite-mark input")?.checked).toBe(false);
  });

  it("opens the rewrite workspace and submits clearNotes false by default", async () => {
    const note = noteFixture({ id: "n-sticky" });
    const { container, fetchMock } = await renderWorkbenchWithNotes([note], '<p data-block-id="b">这里有 关键短语 需要理解。</p>');
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/api/articles/article/rewrite/") && method === "POST") {
        return { ok: true, status: 202, json: async () => ({ job: { id: "job-rewrite", status: "queued" }, deduplicated: false }) };
      }
      if (url.includes("/api/articles/article/rewrite/")) {
        return { ok: true, json: async () => ({ job: null }) };
      }
      if (url.includes("/api/articles/article/notes/")) {
        return { ok: true, json: async () => ({ notes: [note], replies: [] }) };
      }
      return { ok: true, json: async () => ({}) };
    });

    const trigger = container.querySelector<HTMLButtonElement>(".rewrite-trigger")!;
    expect(trigger.textContent).toContain("改写");
    expect(trigger.querySelector(".rewrite-count-pill")?.textContent).toBe("1");
    await act(async () => {
      trigger.click();
      await flush();
    });
    const popover = container.querySelector<HTMLElement>("#rewrite-panel")!;
    expect(popover.textContent).toContain("已纳入 1 / 1 条");
    expect(popover.textContent).toContain("默认保留核心事实与结构");
    expect(popover.textContent).toContain("参考来源");
    const presetLabels = [...popover.querySelectorAll<HTMLButtonElement>(".rewrite-presets .prompt-chip")].map((button) => button.textContent);
    expect(presetLabels).toEqual(["图解化密集段落", "补充核心源码片段", "融入笔记与问答结论", "完善参考来源与延伸阅读", "精简重构"]);
    const instructionInput = popover.querySelector<HTMLTextAreaElement>("#rewrite-instruction")!;
    expect(instructionInput).not.toBeNull();
    await act(async () => {
      popover.querySelector<HTMLButtonElement>(".rewrite-presets .prompt-chip")?.click();
      await flush();
    });
    expect(instructionInput.value).toBe("图解化密集段落");

    const submit = [...popover.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "提交改写任务")!;
    await act(async () => {
      submit.click();
      await flush();
    });
    const rewritePost = fetchMock.mock.calls.find(([url, init]) => String(url).includes("/api/articles/article/rewrite/") && init?.method === "POST");
    expect(rewritePost).toBeDefined();
    expect(JSON.parse(String(rewritePost?.[1]?.body))).toMatchObject({ instruction: "图解化密集段落", noteIds: [note.id], clearNotes: false, markNotesResolved: false });
  });

  it("submits a quick rewrite with default guidance and no notes", async () => {
    const { container, fetchMock } = await renderWorkbenchWithNotes([], "<p>正文</p>");
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".rewrite-trigger")?.click();
      await flush();
    });
    const submit = container.querySelector<HTMLButtonElement>(".rewrite-submit-row button")!;
    expect(submit.disabled).toBe(false);
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ job: { id: "job-rewrite", status: "queued" } }) });
    await act(async () => {
      submit.click();
      await flush();
    });
    const rewritePost = fetchMock.mock.calls.find(([url, init]) => String(url).includes("/api/articles/article/rewrite/") && init?.method === "POST");
    expect(JSON.parse(String(rewritePost?.[1]?.body))).toMatchObject({ instruction: "", noteIds: [], clearNotes: false });
    expect(submit.disabled).toBe(true);
  });

  it("saves a highlight directly from the sidebar selection preview and includes it in rewrite", async () => {
    const { container, fetchMock } = await renderWorkbenchWithNotes([], '<p data-block-id="b">正文第一段用于验证浮动操作。</p>');
    await selectParagraphText(container);
    const panelButton = [...container.querySelectorAll<HTMLButtonElement>('[role="toolbar"] button')]
      .find((button) => button.textContent?.includes("面板"))!;
    await act(async () => {
      panelButton.click();
      await nextFrame();
    });

    const preview = container.querySelector<HTMLElement>(".selection-preview")!;
    expect(preview.textContent).toContain("划线保存");
    await act(async () => {
      [...preview.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "划线保存")?.click();
      await flush();
      await flush();
    });
    const post = fetchMock.mock.calls.find(([url, init]) => String(url).includes("/api/articles/article/notes/") && init?.method === "POST");
    expect(post).toBeDefined();
    expect(JSON.parse(String(post?.[1]?.body))).toMatchObject({ kind: "note", blockId: "b" });
    expect(container.querySelector(".selection-preview")).toBeNull();
    expect(container.querySelector(".rewrite-count-pill")?.textContent).toBe("1");
    expect(container.querySelector("#rewrite-panel")?.textContent).toContain("已纳入 1 / 1 条");
  });

  it("keeps the quick-add composer compact, clears selections, and submits questions", async () => {
    const { container, fetchMock } = await renderWorkbenchWithNotes([], '<p data-block-id="b">正文第一段用于验证浮动操作。</p>');
    await selectParagraphText(container);
    const panelButton = [...container.querySelectorAll<HTMLButtonElement>('[role="toolbar"] button')]
      .find((button) => button.textContent?.includes("面板"))!;
    await act(async () => {
      panelButton.click();
      await nextFrame();
    });

    const preview = container.querySelector<HTMLElement>(".selection-preview")!;
    expect(preview.textContent).toContain("清除选区");
    await act(async () => {
      [...preview.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "清除选区")?.click();
      await flush();
    });
    expect(container.querySelector(".selection-preview")).toBeNull();

    const textarea = container.querySelector<HTMLTextAreaElement>("#new-note-body")!;
    expect(textarea.getAttribute("rows")).toBe("2");
    expect(container.querySelector('label[for="new-note-body"]')).not.toBeNull();
    const choices = [...container.querySelectorAll<HTMLInputElement>('.segmented-control input[name="note-kind"]')];
    expect(choices).toHaveLength(2);
    await act(async () => {
      choices[1]?.click();
      await flush();
    });
    const submit = [...container.querySelectorAll<HTMLButtonElement>(".quick-add-actions button")].find((button) => button.textContent === "提问")!;
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      valueSetter.call(textarea, "这段的因果链是什么？");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      await flush();
    });
    await act(async () => {
      submit.click();
      await flush();
      await flush();
    });
    const post = fetchMock.mock.calls.find(([url, init]) => String(url).includes("/api/articles/article/notes/") && init?.method === "POST");
    expect(post).toBeDefined();
    expect(JSON.parse(String(post?.[1]?.body))).toMatchObject({ kind: "question", body: "这段的因果链是什么？" });
    expect(fetchMock.mock.calls.some(([url, init]) => String(url).includes("/api/notes/created-0/ask/") && init?.method === "POST")).toBe(true);
  });

  it("collapses question follow-up behind a toggle and submits it inline", async () => {
    const question = noteFixture({ id: "q-follow", kind: "question", status: "answered", body: "为什么这里成立？" });
    const reply: NoteReply = {
      id: "r1",
      noteId: question.id,
      author: "assistant",
      body: "因为不变量在每一步都保持。",
      sourcesJson: null,
      jobId: null,
      createdAt: "2026-01-01T00:00:01.000Z",
    };
    const { container, fetchMock } = await renderWorkbenchWithNotes([question], '<p data-block-id="b">这里有 关键短语 需要理解。</p>', [reply]);
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".drawer-toggle")?.click();
      await nextFrame();
    });
    const card = container.querySelector<HTMLElement>(`article.note[data-note-id="${question.id}"]`)!;
    expect(card.querySelector(".followup")).toBeNull();
    const toggle = [...card.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "追问")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-controls")).toBe(`followup-${question.id}`);

    await act(async () => {
      toggle.click();
      await nextFrame();
    });
    const followup = card.querySelector<HTMLElement>(".followup")!;
    const textarea = followup.querySelector<HTMLTextAreaElement>("textarea")!;
    expect(document.activeElement).toBe(textarea);
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      valueSetter.call(textarea, "请补充边界条件");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      await flush();
    });
    await act(async () => {
      [...followup.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "发送")?.click();
      await flush();
      await flush();
      await nextFrame();
    });

    const replyPost = fetchMock.mock.calls.find(([url, init]) => String(url).includes(`/api/notes/${question.id}/replies/`) && init?.method === "POST");
    expect(replyPost).toBeDefined();
    expect(JSON.parse(String(replyPost?.[1]?.body))).toEqual({ body: "请补充边界条件" });
    expect(fetchMock.mock.calls.some(([url, init]) => String(url).includes(`/api/notes/${question.id}/ask/`) && init?.method === "POST")).toBe(true);
    expect(card.querySelector(".followup")).toBeNull();
    expect(document.activeElement).toBe(toggle);
  });
});

describe("inline note editing and rewrite controls", () => {
  const note = {
    id: "n1",
    slug: "article",
    kind: "note" as const,
    status: "open" as const,
    blockId: null,
    quoteExact: "高亮原文",
    quotePrefix: null,
    quoteSuffix: null,
    quoteRaw: null,
    snippetKind: null,
    snippetLanguage: null,
    blockIndex: null,
    anchorSection: null,
    anchorArticleUpdatedAt: null,
    body: "划线：高亮原文",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const job = {
    id: "job-rewrite", type: "rewrite_article", idempotencyKey: "rewrite-in-place:article", profileId: "deep-research-default",
    payloadJson: JSON.stringify({ slug: "article" }), resultJson: null, status: "queued" as const, priority: 0, attempts: 0, maxAttempts: 3,
    runAfter: "", leaseOwner: null, leaseExpiresAt: null, cancelRequested: false, error: null, createdAt: "", startedAt: null, finishedAt: null,
  };

  async function renderWorkbenchWithNote(fromHighlight = false) {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    let savedNote = { ...note, blockId: "b" };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/api/notes/n1/") && method === "PATCH") {
        savedNote = { ...savedNote, ...JSON.parse(String(init?.body)) };
        return { ok: true, json: async () => ({ note: savedNote }) };
      }
      if (url.includes(`/api/articles/article/notes/`)) {
        return { ok: true, json: async () => ({ notes: [savedNote], replies: [], repos: ["https://github.com/org/repo"] }) };
      }
      if (url.includes(`/api/articles/article/rewrite/`) && method === "POST") {
        return { ok: true, status: 202, json: async () => ({ job, deduplicated: false }) };
      }
      if (url.includes(`/api/articles/article/rewrite/`)) {
        return { ok: true, json: async () => ({ job: null }) };
      }
      return { ok: true, json: async () => ({ jobs: [] }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<ArticleWorkbench slug="article" html={'<p data-block-id="b">正文第一段。<strong>高亮原文</strong></p>'} />);
      await flush();
    });
    mounted.push({ root, container });
    await act(async () => {
      container.querySelector<HTMLElement>(fromHighlight ? "mark.note-highlight" : ".drawer-toggle")!.click();
      await nextFrame();
    });
    return { container, fetchMock };
  }

  async function nextFrame() {
    if (typeof requestAnimationFrame === "function") {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    }
    await flush();
  }

  it("keeps highlight excerpts unduplicated and makes Escape cancel only the inline editor", async () => {
    const { container } = await renderWorkbenchWithNote();
    const noteCard = container.querySelector("article.note")!;
    expect((noteCard.textContent?.match(/高亮原文/g) ?? []).length).toBe(1);
    expect(noteCard.querySelector("blockquote")?.textContent).toContain("高亮原文");
    expect(noteCard.querySelector("p")?.textContent ?? "").not.toContain("划线：");

    const editButton = noteCard.querySelector<HTMLButtonElement>('button[aria-label^="添加笔记"]')!;
    expect(editButton.textContent).toBe("添加笔记");
    await act(async () => {
      editButton.click();
      await nextFrame();
    });
    const textarea = noteCard.querySelector<HTMLTextAreaElement>(".note-editor textarea")!;
    expect(textarea).not.toBeNull();
    expect(textarea.value).toBe("");
    expect(noteCard.querySelector('label[for="edit-note-n1"]')).not.toBeNull();
    expect(textarea.getAttribute("aria-describedby")).toBe("edit-note-hint-n1");
    expect(document.activeElement).toBe(textarea);
    expect(noteCard.textContent).toContain("保存");
    expect(noteCard.textContent).toContain("取消");

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await nextFrame();
    });
    expect(noteCard.querySelector(".note-editor textarea")).toBeNull();
    expect(container.querySelector("#note-drawer")).not.toBeNull();
    expect(document.activeElement).toBe(noteCard.querySelector('button[aria-label^="添加笔记"]'));
  });

  it("opens a blank editor from a highlight and adds text without duplicating the note", async () => {
    const { container, fetchMock } = await renderWorkbenchWithNote(true);
    const textarea = container.querySelector<HTMLTextAreaElement>(".note-editor textarea")!;
    expect(document.activeElement).toBe(textarea);
    expect(textarea.value).toBe("");
    const body = "高亮原文中需要先解释不变量";
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      valueSetter.call(textarea, body);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      await flush();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".close-drawer")!.click();
      await nextFrame();
    });
    await act(async () => {
      container.querySelector("mark.note-highlight")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await nextFrame();
    });
    const noteCard = container.querySelector("article.note")!;
    const draft = noteCard.querySelector<HTMLTextAreaElement>(".note-editor textarea")!;
    expect(document.activeElement).toBe(draft);
    expect(draft.value).toBe(body);
    const save = [...noteCard.querySelectorAll<HTMLButtonElement>(".note-editor button")].find((button) => button.textContent === "保存")!;
    expect(save.getAttribute("aria-busy")).toBe("false");
    expect(save.disabled).toBe(false);
    await act(async () => {
      save.click();
      await flush();
    });
    const patch = fetchMock.mock.calls.find(([url, init]) => String(url).includes("/api/notes/n1/") && init?.method === "PATCH");
    expect(patch).toBeDefined();
    expect(JSON.parse(String(patch?.[1]?.body))).toEqual({ body });
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    expect(container.querySelector('mark[data-note-id="n1"]')?.textContent).toBe("高亮原文");
    expect(noteCard.querySelector("blockquote")?.textContent).toBe("高亮原文");
    expect(noteCard.querySelector("p")?.textContent).toBe(body);
    expect(noteCard.querySelector('button[aria-label^="编辑笔记"]')).not.toBeNull();
    expect(container.querySelector(".workbench > p[role=\"status\"]")?.textContent).toBe("笔记已更新");
  });

  it("exposes resolve and rewrite marking controls plus an accessible rewrite panel", async () => {
    const { container, fetchMock } = await renderWorkbenchWithNote();
    const noteCard = container.querySelector("article.note")!;
    await act(async () => { noteCard.querySelector<HTMLButtonElement>(".more-actions button")!.click(); await flush(); });
    const resolveButton = [...noteCard.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "标为已解决")!;
    expect(resolveButton.getAttribute("aria-label")).toContain("标记已解决");
    const mark = noteCard.querySelector<HTMLInputElement>(".rewrite-mark input")!;
    expect(mark.checked).toBe(true);
    expect(noteCard.querySelector(".rewrite-mark")?.textContent).toContain("纳入改写");

    await act(async () => {
      resolveButton.click();
      await flush();
    });
    const resolvePatch = fetchMock.mock.calls.find(([url, init]) => String(url).includes("/api/notes/n1/") && init?.method === "PATCH" && String(init.body).includes("resolved"));
    expect(resolvePatch).toBeDefined();

    await act(async () => { container.querySelector<HTMLButtonElement>('[aria-controls="rewrite-panel"]')!.click(); await flush(); });
    const panel = container.querySelector<HTMLElement>(".rewrite-top-region")!;
    expect(panel.querySelector('label[for="rewrite-instruction"]')).not.toBeNull();
    expect(panel.querySelector("#rewrite-instruction")?.getAttribute("aria-describedby")).toBe("rewrite-submit-hint");
    expect(panel.textContent).toContain("已纳入 1 / 1 条");
    expect(panel.textContent).toContain("结合仓库源码核对 (DeepWiki)");
    expect(panel.textContent).toContain("改写后标为已解决");
    const submit = [...panel.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "提交改写任务")!;
    const optionInput = (label: string) => [...panel.querySelectorAll<HTMLLabelElement>("label.check")]
      .find((item) => item.textContent?.includes(label))?.querySelector<HTMLInputElement>("input")!;
    await act(async () => {
      optionInput("改写后标为已解决").click();
      await flush();
    });
    expect(optionInput("改写后标为已解决").checked).toBe(true);
    await act(async () => {
      [...panel.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "清空")?.click();
      await flush();
    });
    expect(submit.disabled).toBe(false);

    await act(async () => {
      [...panel.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "图解化密集段落")?.click();
      await flush();
    });
    expect(panel.querySelector<HTMLTextAreaElement>("#rewrite-instruction")?.value).toBe("图解化密集段落");
    expect(submit.disabled).toBe(false);

    await act(async () => {
      submit.click();
      await flush();
    });
    const rewritePost = fetchMock.mock.calls.find(([url, init]) => String(url).includes("/api/articles/article/rewrite/") && init?.method === "POST");
    expect(rewritePost).toBeDefined();
    expect(rewritePost?.[1]?.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(rewritePost?.[1]?.body))).toMatchObject({ instruction: "图解化密集段落", noteIds: [], useDeepWiki: true, markNotesResolved: true, clearNotes: false });
    expect(panel.textContent).toContain("正在改写本文…");
    expect(panel.querySelector('a[href="/queue/"]')).not.toBeNull();
  });

  it("clears rewrite busy state and surfaces a helpful timeout error", async () => {
    const { container, fetchMock } = await renderWorkbenchWithNote();
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/api/articles/article/rewrite/") && (init?.method ?? "GET") === "POST") {
        const error = new Error("The operation timed out");
        error.name = "TimeoutError";
        throw error;
      }
      return original(input, init);
    });
    await act(async () => { container.querySelector<HTMLButtonElement>('[aria-controls="rewrite-panel"]')!.click(); await flush(); });
    const panel = container.querySelector<HTMLElement>(".rewrite-top-region")!;
    await act(async () => {
      [...panel.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "图解化密集段落")?.click();
      await flush();
    });
    const submit = [...panel.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "提交改写任务")!;
    await act(async () => {
      submit.click();
      await flush();
    });
    expect(panel.querySelector('p.error[role="alert"]')?.textContent).toBe("请求超时，请确认本地开发服务已重启并正常运行");
    expect([...panel.querySelectorAll<HTMLButtonElement>("button")].some((button) => button.textContent === "提交中…")).toBe(false);
  });

  it("supports decoupled standalone quote + text notes without binding to article selection", async () => {
    const { container, fetchMock } = await renderWorkbenchWithNote();
    const quoteToggle = container.querySelector<HTMLButtonElement>(".composer-quote-toggle")!;
    await act(async () => {
      quoteToggle.click();
      await flush();
    });
    const quoteInput = container.querySelector<HTMLTextAreaElement>("#new-note-quote")!;
    const bodyInput = container.querySelector<HTMLTextAreaElement>("#new-note-body")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(quoteInput, "外部参考原句：UI 是可寻址资源");
      quoteInput.dispatchEvent(new Event("input", { bubbles: true }));
      setter.call(bodyInput, "可以把这段对比放进架构章节");
      bodyInput.dispatchEvent(new Event("input", { bubbles: true }));
      await flush();
    });
    const saveBtn = container.querySelector<HTMLButtonElement>(".quick-add-actions button")!;
    await act(async () => {
      saveBtn.click();
      await flush();
    });
    const notePost = fetchMock.mock.calls.find(([url, init]) => String(url).includes("/api/articles/article/notes/") && init?.method === "POST");
    expect(notePost).toBeDefined();
    const payload = JSON.parse(String(notePost?.[1]?.body)) as Record<string, unknown>;
    expect(payload.quoteExact).toBe("外部参考原句：UI 是可寻址资源");
    expect(payload.body).toBe("可以把这段对比放进架构章节");
    expect(payload.blockId).toBeUndefined();
  });

  it("cancels only the inline editor when Escape is pressed on Save or Cancel buttons", async () => {
    const { container } = await renderWorkbenchWithNote();
    const noteCard = container.querySelector("article.note")!;
    const editButton = noteCard.querySelector<HTMLButtonElement>('button[aria-label^="添加笔记"]')!;
    await act(async () => {
      editButton.click();
      await nextFrame();
    });

    const saveButton = [...noteCard.querySelectorAll<HTMLButtonElement>(".note-editor button")]
      .find((button) => button.textContent === "保存")!;
    saveButton.focus();
    await act(async () => {
      saveButton.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, metaKey: true }));
      await nextFrame();
    });
    expect(noteCard.querySelector(".note-editor")).not.toBeNull();

    await act(async () => {
      saveButton.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await nextFrame();
    });
    expect(noteCard.querySelector(".note-editor")).toBeNull();
    expect(container.querySelector("#note-drawer")).not.toBeNull();
    expect(document.activeElement).toBe(noteCard.querySelector('button[aria-label^="添加笔记"]'));
  });

  it("cancels only the followup composer when Escape is pressed on Send or Cancel buttons", async () => {
    const question = noteFixture({ id: "q-esc", kind: "question", status: "answered", body: "问题内容？" });
    const { container } = await renderWorkbenchWithNotes([question], '<p data-block-id="b">正文</p>');
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".drawer-toggle")?.click();
      await nextFrame();
    });
    const card = container.querySelector<HTMLElement>(`article.note[data-note-id="${question.id}"]`)!;
    const toggle = [...card.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "追问")!;
    await act(async () => {
      toggle.click();
      await nextFrame();
    });

    const sendButton = [...card.querySelectorAll<HTMLButtonElement>(".followup button")]
      .find((button) => button.textContent === "发送")!;
    sendButton.focus();
    await act(async () => {
      sendButton.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await nextFrame();
    });
    expect(card.querySelector(".followup")).toBeNull();
    expect(container.querySelector("#note-drawer")).not.toBeNull();
    expect(document.activeElement).toBe(toggle);
  });

  it("cancels only delete confirmation when Escape is pressed on 确认删除 inside MoreActions", async () => {
    const { container } = await renderWorkbenchWithNote();
    const noteCard = container.querySelector("article.note")!;
    await act(async () => {
      noteCard.querySelector<HTMLButtonElement>(".more-actions > button")!.click();
      await flush();
    });
    await act(async () => {
      noteCard.querySelector<HTMLButtonElement>('button[aria-label^="删除笔记："]')!.click();
      await nextFrame();
    });
    const confirmButton = noteCard.querySelector<HTMLButtonElement>('button[aria-label^="确认删除笔记："]')!;
    confirmButton.focus();
    await act(async () => {
      confirmButton.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await nextFrame();
    });
    expect(noteCard.querySelector(".action-menu")).not.toBeNull();
    expect(noteCard.querySelector('button[aria-label^="确认删除笔记："]')).toBeNull();
    expect(container.querySelector("#note-drawer")).not.toBeNull();
  });

  it("does not close #note-drawer on Escape when an inner edit or export dialog is active", async () => {
    const { container } = await renderWorkbenchWithNote();
    const noteCard = container.querySelector("article.note")!;
    await act(async () => {
      noteCard.querySelector<HTMLButtonElement>('button[aria-label^="添加笔记"]')!.click();
      await nextFrame();
    });

    const drawer = container.querySelector<HTMLDialogElement>("#note-drawer")!;
    await act(async () => {
      drawer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await nextFrame();
    });
    expect(noteCard.querySelector(".note-editor")).toBeNull();
    expect(container.querySelector("#note-drawer")).not.toBeNull();

    const exportBtn = container.querySelector<HTMLButtonElement>('button[aria-label="导出或发布本文"]')!;
    await act(async () => {
      exportBtn.click();
      await nextFrame();
    });
    const exportDialog = container.querySelector<HTMLDialogElement>("dialog.export-overlay")!;
    expect(exportDialog.open).toBe(true);
    await act(async () => {
      exportDialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await nextFrame();
    });
    expect(container.querySelector("dialog.export-overlay")).toBeNull();
    expect(container.querySelector("#note-drawer")).not.toBeNull();
  });
});
