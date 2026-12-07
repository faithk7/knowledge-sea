// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { ArticleWorkbench, computeBubblePosition } from "../src/components/ArticleWorkbench";
import { SearchForm } from "../src/components/SearchForm";
import { StarButton } from "../src/components/StarButton";
import type { Query } from "../src/lib/search";

const query: Query = { q: "agent", topics: ["agents"], tags: [], starred: false, includeNotes: false, page: 1 };
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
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
  it("connects the search input to its shortcut and filter hint", () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    const html = renderToStaticMarkup(<SearchForm query={query} topics={[{ id: "agents", label: "Agents" }]} tags={[]} />);
    expect(html).toContain('<label for="q">');
    expect(html).toContain('aria-keyshortcuts="/"');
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
    body: "划线：高亮原文",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const job = {
    id: "job-rewrite", type: "rewrite_article", idempotencyKey: "rewrite-in-place:article", profileId: "deep-research-default",
    payloadJson: JSON.stringify({ slug: "article" }), resultJson: null, status: "queued" as const, priority: 0, attempts: 0, maxAttempts: 3,
    runAfter: "", leaseOwner: null, leaseExpiresAt: null, cancelRequested: false, error: null, createdAt: "", startedAt: null, finishedAt: null,
  };

  async function renderWorkbenchWithNote() {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/api/notes/n1/") && method === "PATCH") {
        return { ok: true, json: async () => ({ note: { ...note, ...JSON.parse(String(init?.body)) } }) };
      }
      if (url.includes(`/api/articles/article/notes/`)) {
        return { ok: true, json: async () => ({ notes: [note], replies: [], repos: ["https://github.com/org/repo"] }) };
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
      root.render(<ArticleWorkbench slug="article" html="<p data-block-id=&quot;b&quot;>正文第一段。</p>" />);
      await flush();
    });
    mounted.push({ root, container });
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".drawer-toggle")?.click();
      await flush();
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

    const editButton = noteCard.querySelector<HTMLButtonElement>('button[aria-label^="编辑笔记"]')!;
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
    expect(document.activeElement).toBe(noteCard.querySelector('button[aria-label^="编辑笔记"]'));
  });

  it("saves inline edits with the note PATCH mutation control", async () => {
    const { container, fetchMock } = await renderWorkbenchWithNote();
    const noteCard = container.querySelector("article.note")!;
    await act(async () => {
      noteCard.querySelector<HTMLButtonElement>('button[aria-label^="编辑笔记"]')?.click();
      await nextFrame();
    });
    const textarea = noteCard.querySelector<HTMLTextAreaElement>(".note-editor textarea")!;
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      valueSetter.call(textarea, "补充：这里需要先解释不变量");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      await flush();
    });
    const save = [...noteCard.querySelectorAll<HTMLButtonElement>(".note-editor button")].find((button) => button.textContent === "保存")!;
    expect(save.getAttribute("aria-busy")).toBe("false");
    expect(save.disabled).toBe(false);
    await act(async () => {
      save.click();
      await flush();
    });
    const patch = fetchMock.mock.calls.find(([url, init]) => String(url).includes("/api/notes/n1/") && init?.method === "PATCH");
    expect(patch).toBeDefined();
    expect(JSON.parse(String(patch?.[1]?.body))).toEqual({ body: "补充：这里需要先解释不变量" });
    expect(container.querySelector(".workbench > p[role=\"status\"]")?.textContent).toBe("笔记已更新");
  });

  it("exposes resolve and rewrite marking controls plus an accessible rewrite panel", async () => {
    const { container, fetchMock } = await renderWorkbenchWithNote();
    const noteCard = container.querySelector("article.note")!;
    const resolveButton = [...noteCard.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "标记已解决")!;
    expect(resolveButton.getAttribute("aria-label")).toContain("标记已解决");
    const mark = noteCard.querySelector<HTMLInputElement>(".rewrite-mark input")!;
    expect(mark.checked).toBe(true);
    expect(noteCard.querySelector(".rewrite-mark")?.textContent).toContain("纳入改写");

    const panel = container.querySelector<HTMLElement>(".rewrite-panel")!;
    expect(panel.querySelector('label[for="rewrite-instruction"]')).not.toBeNull();
    expect(panel.querySelector("#rewrite-instruction")?.getAttribute("aria-describedby")).toBe("rewrite-submit-hint");
    expect(panel.textContent).toContain("已选 1 / 1 条笔记与问答");
    expect(panel.textContent).toContain("结合仓库源码核对 (DeepWiki)");
    expect(panel.textContent).toContain("改写后将纳入的笔记标为已解决");
    const submit = [...panel.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "提交改写任务")!;

    await act(async () => {
      [...panel.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "清空")?.click();
      await flush();
    });
    expect(mark.checked).toBe(false);
    expect(submit.disabled).toBe(true);

    await act(async () => {
      [...panel.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "图解化密集段落")?.click();
      await flush();
    });
    expect(panel.querySelector<HTMLTextAreaElement>("#rewrite-instruction")?.value).toBe("图解化密集段落");
    expect(submit.disabled).toBe(false);

    await act(async () => {
      resolveButton.click();
      await flush();
    });
    const resolvePatch = fetchMock.mock.calls.find(([url, init]) => String(url).includes("/api/notes/n1/") && init?.method === "PATCH" && String(init.body).includes("resolved"));
    expect(resolvePatch).toBeDefined();

    await act(async () => {
      submit.click();
      await flush();
    });
    const rewritePost = fetchMock.mock.calls.find(([url, init]) => String(url).includes("/api/articles/article/rewrite/") && init?.method === "POST");
    expect(rewritePost).toBeDefined();
    expect(rewritePost?.[1]?.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(rewritePost?.[1]?.body))).toMatchObject({ instruction: "图解化密集段落", noteIds: [], useDeepWiki: true, markNotesResolved: false });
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
    const panel = container.querySelector<HTMLElement>(".rewrite-panel")!;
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
});
