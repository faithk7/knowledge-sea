// @vitest-environment happy-dom

import { readFileSync } from "node:fs";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearApiCache, fetchArticle, fetchArticles, fetchTaxonomy, getCached, prefetchRoute, useApi, type ArticleResponse, type ArticlesResponse, type TaxonomyResponse } from "../src/desktop/api";
import Link from "../src/desktop/compat/next-link";
import { usePathname, useSearchParams } from "../src/desktop/compat/next-navigation";
import { App } from "../src/desktop/App";
import { SiteHeader } from "../src/components/SiteNav";
import { navigate, refresh } from "../src/desktop/router";
import { HomePage } from "../src/desktop/pages/HomePage";
import { ArticleWorkbench } from "../src/components/ArticleWorkbench";
import { ExportPublishDrawer } from "../src/components/ExportPublishDrawer";
import { HeaderArticleBackButton } from "../src/components/ArticleBackButton";
import { ArticleMenu, MoreActions } from "../src/components/MoreActions";
import { SearchForm } from "../src/components/SearchForm";
import { QueueView } from "../src/app/queue/QueueView";
import { ExplorePage } from "../src/desktop/pages/ExplorePage";
import type { Job } from "../src/lib/store/types";
import type { Note } from "../src/lib/store/types";

vi.mock("next/link", async () => ({ default: (await import("../src/desktop/compat/next-link")).default }));
vi.mock("next/navigation", async () => await import("../src/desktop/compat/next-navigation"));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function settle(times = 4) {
  for (let index = 0; index < times; index += 1) await flush();
}

async function render(ui: ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(ui);
    await settle();
  });
  mounted.push({ root, container });
  return container;
}

async function click(element: Element | null | undefined) {
  expect(element).not.toBeNull();
  await act(async () => {
    element!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await settle(2);
  });
}

function json(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

const meta = {
  slug: "article",
  title: "桌面文章",
  summary: "摘要",
  topics: ["agents"],
  tags: [],
  language: "zh" as const,
  publishedAt: "2026-01-01T00:00:00.000Z",
  recommended: true,
  related: [],
  starred: false,
};

const article = {
  ...meta,
  updatedAt: null,
  html: '<h2 id="section-one">一</h2><p data-block-id="b">正文</p>',
  markdown: "正文",
  plainText: "正文",
  headings: [{ id: "section-one", text: "一", depth: 2 }],
};

const taxonomy = { topics: [{ id: "agents", label: "Agent" }], tags: [] };

function noteFixture(): Note {
  return {
    id: "note-1",
    slug: "article",
    kind: "note",
    status: "open",
    blockId: "b",
    quoteExact: null,
    quotePrefix: null,
    quoteSuffix: null,
    quoteRaw: null,
    snippetKind: null,
    snippetLanguage: null,
    blockIndex: null,
    anchorSection: null,
    anchorArticleUpdatedAt: null,
    body: "笔记正文",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function jobFixture(): Job {
  return {
    id: "job-1",
    type: "generate_article",
    idempotencyKey: null,
    profileId: "old-profile",
    payloadJson: JSON.stringify({ title: "主题", prompt: "旧提示词" }),
    resultJson: null,
    status: "failed",
    priority: 0,
    attempts: 1,
    maxAttempts: 3,
    rateLimitRetries: 0,
    rateLimitWaitMs: 0,
    runAfter: "2026-01-01T00:00:00.000Z",
    leaseOwner: null,
    leaseExpiresAt: null,
    cancelRequested: false,
    error: "失败",
    createdAt: "2026-01-01T00:00:00.000Z",
    startedAt: null,
    finishedAt: null,
  };
}

beforeEach(() => {
  clearApiCache();
});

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
  window.history.replaceState(null, "", "/");
  document.title = "";
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("desktop SPA router compatibility", () => {
  it("intercepts internal Link clicks but not external or modified clicks", async () => {
    window.history.replaceState(null, "", "/start?x=1");
    const Probe = () => {
      const pathname = usePathname();
      const params = useSearchParams();
      return <output>{`${pathname}|${params.get("q") ?? ""}`}</output>;
    };
    const container = await render(
      <>
        <Link href="/search/?q=agent">internal</Link>
        <Link href="https://example.com/search/?q=agent">external</Link>
        <Link href="/queue/?q=agent">modified</Link>
        <Probe />
      </>,
    );

    const internal = container.querySelector<HTMLAnchorElement>("a[href='/search/?q=agent']")!;
    const internalClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => {
      internal.dispatchEvent(internalClick);
      await settle(2);
    });
    expect(internalClick.defaultPrevented).toBe(true);
    expect(window.location.pathname).toBe("/search/");
    expect(window.location.search).toBe("?q=agent");
    expect(container.querySelector("output")?.textContent).toBe("/search/|agent");

    const pushSpy = vi.spyOn(window.history, "pushState");
    const externalClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    container.querySelector<HTMLAnchorElement>("a[href^='https://example.com']")!.dispatchEvent(externalClick);
    expect(externalClick.defaultPrevented).toBe(false);
    expect(pushSpy).not.toHaveBeenCalled();

    const modifiedClick = new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true });
    container.querySelector<HTMLAnchorElement>("a[href='/queue/?q=agent']")!.dispatchEvent(modifiedClick);
    expect(modifiedClick.defaultPrevented).toBe(false);
    expect(pushSpy).not.toHaveBeenCalled();
  });
});

describe("desktop pages", () => {
  it("opens slash search from the queue, respects editors and returns to the previous view", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    window.history.replaceState(null, "", "/queue/?job=job-1");
    vi.stubGlobal("fetch", vi.fn(async () => json({ items: [meta], total: 1 })));
    const container = await render(<><SiteHeader fallbackHref="/" /><textarea /></>);
    const key = async (target: EventTarget, key: string) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      await act(async () => { target.dispatchEvent(event); await settle(); });
      return event.defaultPrevented;
    };
    expect(await key(container.querySelector("textarea")!, "/")).toBe(false);
    expect(await key(document, "/")).toBe(true);
    await act(async () => { await settle(); });
    const input = container.querySelector<HTMLInputElement>('[role="combobox"]')!;
    expect(document.activeElement).toBe(input);
    expect(await key(input, "/")).toBe(false);
    expect(await key(input, "ArrowDown")).toBe(true);
    expect(await key(input, "Enter")).toBe(true);
    expect(window.location.pathname).toBe("/articles/article/");
    await click(container.querySelector(".article-back-button"));
    expect(window.location.pathname + window.location.search).toBe("/queue/?job=job-1");
    await key(document, "/");
    expect(await key(container.querySelector('[role="combobox"]')!, "Escape")).toBe(true);
    expect(container.querySelector("dialog[open]")).toBeNull();
  });

  it("creates a collection from an article and reopens it from the toolbar", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    const collections: { name: string; slugs: string[] }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/articles/") return json({ articles: [meta] });
      if (!init?.method) return json({ collections: [...collections] });
      const { name, slug } = JSON.parse(String(init.body));
      collections.push({ name, slugs: [slug] });
      return json({ name }, 201);
    }));
    const container = await render(<><SiteHeader fallbackHref="/" /><ArticleMenu slug={meta.slug} title={meta.title} /></>);
    await click(container.querySelector(".more-actions > button"));
    await click(container.querySelector('.action-menu button[aria-haspopup="dialog"]'));
    const input = container.querySelector<HTMLInputElement>('[aria-label="合集名称"]')!;
    const submit = container.querySelector<HTMLButtonElement>('dialog[open] button[type="submit"]')!;
    expect(submit.disabled).toBe(true);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "  阅读  ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await settle();
    });
    await click(submit);
    expect(collections).toEqual([{ name: "阅读", slugs: ["article"] }]);
    expect(container.querySelector<HTMLInputElement>('dialog[open] input[type="checkbox"]')?.checked).toBe(true);
    await click(container.querySelector('dialog[open] .quick-create-heading button'));
    await click(container.querySelector('[aria-label="我的合集"]'));
    await click(container.querySelector(".collection-panel .library-list button"));
    await act(async () => { await settle(); });
    expect(container.querySelector('.collection-panel a[href="/articles/article/"]')?.textContent).toBe(meta.title);
  });

  it("confirms the whole library, skips active rewrites and retries only failed submissions", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    const articles = Array.from({ length: 22 }, (_, i) => ({ ...meta, slug: String(i) }));
    const submitted: string[] = [];
    const payloads: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/articles/") return json({ articles });
      submitted.push(url);
      payloads.push(JSON.parse(String(init?.body)));
      if (url.includes("/20/") && submitted.length < 22) return json({ error: "被占用" }, 409);
      return json({ job: jobFixture(), deduplicated: url.includes("/0/") });
    }));
    const container = await render(<SiteHeader fallbackHref="/" />);
    const button = (name: string) => Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes(name));
    await click(button("批量操作"));
    await click(button("全选文章"));
    await click(button("下一步（22）"));
    expect(submitted).toHaveLength(0);
    await click(button("确认加入队列"));
    expect(new Set(submitted).size).toBe(22);
    expect(payloads[0]).toMatchObject({ noteIds: [], useDeepWiki: false, clearNotes: false, markNotesResolved: false });
    expect(container.textContent).toContain("已加入队列 20 篇，跳过已有任务 1 篇，失败 1 篇");
    await click(button("仅重试失败项"));
    expect(submitted).toHaveLength(23);
    expect(submitted.at(-1)).toBe("/api/articles/20/rewrite/");
    expect(container.textContent).toContain("已加入队列 21 篇，跳过已有任务 1 篇，失败 0 篇");
  });

  it("keeps home filters compact and reveals active tags from a card", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    window.history.replaceState(null, "", "/");
    const tagged = { ...meta, tags: ["sdk"] };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/articles/") return json({ articles: [tagged], redirects: {} });
      if (String(input) === "/api/taxonomy/") return json({ ...taxonomy, tags: [{ id: "sdk", label: "SDK" }] });
      return json({ items: [tagged], total: 1, page: 1, pageCount: 1 });
    }));
    const container = await render(<App />);
    expect(container.querySelector(".brand")?.getAttribute("aria-describedby")).toBe("brand-tagline");
    expect(container.querySelector("#brand-tagline")?.classList.contains("sr-only")).toBe(true);
    expect(container.querySelector('[role="tooltip"]')).toBeNull();
    expect(container.querySelector(".tag-toggle")?.getAttribute("aria-expanded") === "true").toBe(false);
    expect(container.querySelectorAll(".card .chips a")).toHaveLength(1);
    expect(container.querySelector(".card .meta")?.textContent).not.toMatch(/AI 生成|手动编写/);
    expect(container.querySelector("#main > .search-dock .search-shell")).not.toBeNull();
    expect(container.querySelector(".search-panel .search-shell")).toBeNull();
    expect(container.querySelector("#tag-drawer")?.hasAttribute("hidden")).toBe(true);
    expect(container.querySelector('#tag-drawer input[name="topic"]')).not.toBeNull();
    expect([...container.querySelectorAll("header nav a")].map((a) => a.textContent)).toEqual(["首页", "探索", "队列"]);
    await click(container.querySelector(".card .chips a"));
    expect(window.location.search).toBe("?tag=sdk");
    expect(container.querySelector(".card .chips a")?.getAttribute("aria-current")).toBe("true");
    expect(container.querySelector(".tag-toggle")?.getAttribute("aria-expanded") === "true").toBe(true);
    expect(container.querySelector<HTMLInputElement>('input[name="tag"]')?.checked).toBe(true);
    await click(container.querySelector(".card .chips a"));
    expect(window.location.search).toBe("");
    expect(container.querySelector(".card .chips a")?.hasAttribute("aria-current")).toBe(false);
  });

  it("ranks additions and updates above older featured articles on the homepage", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "0");
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/articles/") return json({ articles: [
        meta,
        { ...meta, slug: "updated", title: "刚更新", recommended: false, updatedAt: "2026-06-01T03:00:00Z" },
        { ...meta, slug: "added", title: "刚添加", recommended: false, publishedAt: "2025-01-01", source: { generated_at: "2026-06-01T05:00:00Z" } },
      ], redirects: {} });
      if (url === "/api/taxonomy/") return json(taxonomy);
      return json({ error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const container = await render(<HomePage />);
    expect(container.textContent).toContain("围绕开源软件与");
    expect([...container.querySelectorAll(".card h3")].map((h) => h.textContent)).toEqual(["刚添加", "刚更新", "桌面文章"]);
    expect(container.querySelector(".card:last-child .meta")?.textContent).toContain("精选");
    expect(document.title).toBe("KS");
  });

  it("removes a deleted article from HomePage without nuking unrelated cache entries", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    const otherMeta = { ...meta, slug: "other", title: "保留文章", recommended: false };
    const otherArticle = { ...article, slug: "other", title: "保留文章" };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/articles/" && method === "GET") return json({ articles: [meta, otherMeta], redirects: {} });
      if (url === "/api/taxonomy/") return json(taxonomy);
      if (url === "/api/articles/article/" && method === "GET") return json({ article, related: [otherMeta], starred: false });
      if (url === "/api/articles/other/" && method === "GET") return json({ article: otherArticle, related: [meta], starred: false });
      if (url === "/api/articles/article/" && method === "DELETE") return json({ slug: "article", deleted: true, trashPath: "trash" });
      return json({ error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
    await Promise.all([fetchArticles(), fetchArticle("article"), fetchArticle("other"), fetchTaxonomy()]);
    const listBefore = getCached<ArticlesResponse>("/api/articles/");
    const taxonomyBefore = getCached<TaxonomyResponse>("/api/taxonomy/");
    expect(listBefore?.articles.map((item) => item.slug)).toEqual(["article", "other"]);

    const container = await render(<HomePage />);
    expect(container.textContent).toContain("桌面文章");
    expect(container.textContent).toContain("保留文章");
    const listCalls = () => fetchMock.mock.calls.filter(([input, init]) => String(input) === "/api/articles/" && !(init?.method)).length;
    const taxonomyCalls = () => fetchMock.mock.calls.filter(([input]) => String(input) === "/api/taxonomy/").length;
    const listCallsBeforeDelete = listCalls();
    const taxonomyCallsBeforeDelete = taxonomyCalls();

    expect(container.querySelector('button[aria-label="删除文章：桌面文章"]')).toBeNull();
    await click(container.querySelector('.card-actions .more-actions button'));
    await click(container.querySelector('button[aria-label="删除文章：桌面文章"]'));
    await click(container.querySelector('button[aria-label="确认删除文章：桌面文章"]'));

    expect(fetchMock.mock.calls.some(([input, init]) => String(input) === "/api/articles/article/" && init?.method === "DELETE")).toBe(true);
    expect(container.textContent).not.toContain("桌面文章");
    expect(container.textContent).toContain("保留文章");
    const cachedList = getCached<ArticlesResponse>("/api/articles/");
    expect(cachedList).not.toBe(listBefore);
    expect(cachedList?.articles.map((item) => item.slug)).toEqual(["other"]);
    expect(getCached<ArticleResponse>("/api/articles/article/")).toBeUndefined();
    const otherResponse = getCached<ArticleResponse>("/api/articles/other/");
    expect(otherResponse && "related" in otherResponse ? otherResponse.related : undefined).toEqual([]);
    expect(getCached<TaxonomyResponse>("/api/taxonomy/")).toBe(taxonomyBefore);
    expect(listCalls()).toBe(listCallsBeforeDelete);
    expect(taxonomyCalls()).toBe(taxonomyCallsBeforeDelete);
  });

  it("follows article redirects with replace and renders the target article", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "0");
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    window.history.replaceState(null, "", "/articles/old/");
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/articles/old/") return json({ redirect: { from: "old", to: "article" } });
      if (url === "/api/articles/article/") return json({ article, related: [], starred: false });
      if (url === "/api/taxonomy/") return json(taxonomy);
      return json({ error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const container = await render(<App />);
    expect(window.location.pathname).toBe("/articles/article/");
    expect(container.textContent).toContain("桌面文章");
    expect(container.textContent).toContain("目录");
    expect(document.title).toBe("桌面文章 · KS");
  });
});

describe("desktop instant navigation cache", () => {
  it("renders a prefetched article without a loading flash while revalidating", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "0");
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    window.history.replaceState(null, "", "/articles/article/");
    let revalidating = false;
    const revalidation = deferred<Response>();
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/articles/article/") {
        if (!revalidating) return Promise.resolve(json({ article, related: [], starred: false }));
        return revalidation.promise;
      }
      if (url === "/api/articles/") return Promise.resolve(json({ articles: [meta], redirects: {} }));
      if (url === "/api/taxonomy/") return Promise.resolve(json(taxonomy));
      return Promise.resolve(json({ error: "not found" }, 404));
    });
    vi.stubGlobal("fetch", fetchMock);
    const articleCalls = () => fetchMock.mock.calls.filter(([input]) => String(input) === "/api/articles/article/").length;

    prefetchRoute("/articles/article/");
    await settle();
    expect(articleCalls()).toBe(1);

    revalidating = true;
    const container = await render(<App />);
    expect(container.textContent).toContain("桌面文章");
    expect(container.textContent).not.toContain("加载中…");
    expect(articleCalls()).toBe(2);

    await act(async () => {
      revalidation.resolve(json({ article: { ...article, title: "桌面文章新版" }, related: [], starred: false }));
      await settle();
    });
    expect(container.textContent).toContain("桌面文章新版");
  });

  it("prefetches article and taxonomy data when internal article links are hovered or focused", async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (/^\/api\/articles\/[^/]+\/$/.test(url)) return Promise.resolve(json({ article, related: [], starred: false }));
      if (url === "/api/taxonomy/") return Promise.resolve(json(taxonomy));
      return Promise.resolve(json({ error: "not found" }, 404));
    });
    vi.stubGlobal("fetch", fetchMock);
    const callsFor = (path: string) => fetchMock.mock.calls.filter(([input]) => String(input) === path).length;
    const container = await render(
      <>
        <Link href="/articles/article/">hover article</Link>
        <Link href="/articles/focused/">focus article</Link>
      </>,
    );
    const hovered = container.querySelector<HTMLAnchorElement>("a[href='/articles/article/']")!;
    const focused = container.querySelector<HTMLAnchorElement>("a[href='/articles/focused/']")!;

    await act(async () => {
      hovered.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      await settle();
    });
    expect(callsFor("/api/articles/article/")).toBe(1);
    expect(callsFor("/api/taxonomy/")).toBe(1);
    expect(callsFor("/api/articles/focused/")).toBe(0);

    await act(async () => {
      focused.dispatchEvent(new Event("focusin", { bubbles: true }));
      await settle();
    });
    expect(callsFor("/api/articles/focused/")).toBe(1);
    expect(callsFor("/api/taxonomy/")).toBe(2);
  });

  it("deduplicates concurrent article list and article detail requests", async () => {
    const articlesRequest = deferred<Response>();
    const articleRequest = deferred<Response>();
    const articlesBody = { articles: [meta], redirects: {} };
    const articleBody = { article, related: [], starred: false };
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/articles/") return articlesRequest.promise;
      if (url === "/api/articles/article/") return articleRequest.promise;
      return Promise.resolve(json({ error: "not found" }, 404));
    });
    vi.stubGlobal("fetch", fetchMock);
    const callsFor = (path: string) => fetchMock.mock.calls.filter(([input]) => String(input) === path).length;

    const firstArticles = fetchArticles();
    const secondArticles = fetchArticles();
    const firstArticle = fetchArticle("article");
    const secondArticle = fetchArticle("article");

    expect(callsFor("/api/articles/")).toBe(1);
    expect(callsFor("/api/articles/article/")).toBe(1);
    articlesRequest.resolve(json(articlesBody));
    articleRequest.resolve(json(articleBody));
    await expect(firstArticles).resolves.toEqual(articlesBody);
    await expect(secondArticles).resolves.toEqual(articlesBody);
    await expect(firstArticle).resolves.toEqual(articleBody);
    await expect(secondArticle).resolves.toEqual(articleBody);
  });

  it("does not keep the previous article visible while an uncached article loads", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "0");
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    const articleA = { ...article, slug: "a", title: "文章 A" };
    const articleB = { ...article, slug: "b", title: "文章 B" };
    const requestB = deferred<Response>();
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/articles/a/") return Promise.resolve(json({ article: articleA, related: [], starred: false }));
      if (url === "/api/articles/b/") return requestB.promise;
      if (url === "/api/articles/") return Promise.resolve(json({ articles: [meta], redirects: {} }));
      if (url === "/api/taxonomy/") return Promise.resolve(json(taxonomy));
      return Promise.resolve(json({ error: "not found" }, 404));
    });
    vi.stubGlobal("fetch", fetchMock);
    window.history.replaceState(null, "", "/articles/a/");

    const container = await render(<App />);
    expect(container.textContent).toContain("文章 A");
    await act(async () => {
      navigate("/articles/b/");
      await settle(2);
    });
    expect(container.textContent).not.toContain("文章 A");
    expect(container.textContent).not.toContain("加载中…");

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 130));
    });
    expect(container.textContent).toContain("加载中…");
    await act(async () => {
      requestB.resolve(json({ article: articleB, related: [], starred: false }));
      await settle();
    });
    expect(container.textContent).toContain("文章 B");
    expect(container.textContent).not.toContain("文章 A");
  });

  function LoadingProbe({ states }: { states: boolean[] }) {
    const { data, loading } = useApi((signal) => fetchArticles(signal), [], { cacheKey: "/api/articles/" });
    states.push(loading);
    return <p>{loading ? "加载中…" : data ? "loaded" : "waiting"}</p>;
  }

  it("does not flash the loading indicator for cold fetches faster than 120ms", async () => {
    const request = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn(() => request.promise));
    const states: boolean[] = [];

    const container = await render(<LoadingProbe states={states} />);
    expect(container.textContent).toBe("waiting");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      request.resolve(json({ articles: [meta], redirects: {} }));
      await settle();
    });

    expect(container.textContent).toBe("loaded");
    expect(states).not.toContain(true);
  });

  it("shows the loading indicator when a cold fetch takes longer than 120ms", async () => {
    const request = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn(() => request.promise));
    const states: boolean[] = [];

    const container = await render(<LoadingProbe states={states} />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 140));
    });
    expect(container.textContent).toBe("加载中…");
    expect(states).toContain(true);

    await act(async () => {
      request.resolve(json({ articles: [meta], redirects: {} }));
      await settle();
    });
    expect(container.textContent).toBe("loaded");
  });

  it("invalidates cached article data when refresh is triggered", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "0");
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    window.history.replaceState(null, "", "/articles/article/");
    let title = "刷新前";
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/articles/article/") return Promise.resolve(json({ article: { ...article, title }, related: [], starred: false }));
      if (url === "/api/articles/") return Promise.resolve(json({ articles: [meta], redirects: {} }));
      if (url === "/api/taxonomy/") return Promise.resolve(json(taxonomy));
      return Promise.resolve(json({ error: "not found" }, 404));
    });
    vi.stubGlobal("fetch", fetchMock);
    const articleCalls = () => fetchMock.mock.calls.filter(([input]) => String(input) === "/api/articles/article/").length;

    const container = await render(<App />);
    expect(container.textContent).toContain("刷新前");
    const callsBeforeRefresh = articleCalls();
    title = "刷新后";
    await act(async () => {
      refresh();
      await settle();
    });

    expect(articleCalls()).toBeGreaterThan(callsBeforeRefresh);
    expect(container.textContent).toContain("刷新后");
  });
});

describe("desktop queue explore layout", () => {
  async function pressEnter(target: HTMLElement, options: KeyboardEventInit = {}) {
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...options });
    await act(async () => { target.dispatchEvent(event); await settle(2); });
    return event.defaultPrevented;
  }

  it("keeps the library on its own route while adding and removing filters", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    window.history.replaceState(null, "", "/search/");
    vi.stubGlobal("fetch", vi.fn(async () => json({
      ...taxonomy, tags: [{ id: "sdk", label: "SDK" }], articles: [{ ...meta, tags: ["sdk"] }],
      items: [meta], total: 1, page: 1, pageCount: 1,
    })));
    const container = await render(<App />);
    expect(container.querySelector("h1")?.textContent).toBe("文章库");
    expect(container.querySelector('nav a[aria-current="page"]')?.textContent).toBe("首页");
    const toggle = container.querySelector<HTMLButtonElement>(".tag-toggle")!;
    expect(container.querySelector("#tag-drawer")?.hasAttribute("hidden")).toBe(true);
    await click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })); });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle);
    await click(container.querySelector('input[name="topic"]'));
    expect(window.location.pathname + window.location.search).toBe("/search/?topic=agents");
    await click(container.querySelector('.active-filters button'));
    expect(window.location.pathname + window.location.search).toBe("/search/");
  });

  it("keeps unfiltered articles out of pending and failed note searches and supports retry", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    window.history.replaceState(null, "", "/search/?notes=1");
    const first = deferred<Response>();
    const search = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(json({ items: [], total: 0, page: 1, pageCount: 1 }));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.startsWith("/api/search/") ? search() : json({ ...taxonomy, articles: [meta] })));
    const container = await render(<App />);
    expect(container.textContent).toContain("正在检索笔记");
    expect(container.querySelector(".list")).toBeNull();
    await act(async () => { first.resolve(json({}, 503)); await settle(); });
    expect(container.querySelector(".list")).toBeNull();
    await click(container.querySelector('[role="alert"] button'));
    expect(container.textContent).toContain("没有搜索结果");
  });

  it("separates the topic pool from the queue and filters jobs by status", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    window.history.replaceState(null, "", "/queue/");
    const jobs = [jobFixture(), { ...jobFixture(), id: "job-2", status: "running" }];
    vi.stubGlobal("fetch", vi.fn(async () => json({ ...taxonomy, articles: [meta], profiles: [], jobs, topics: [] })));
    const container = await render(<App />);
    expect(container.querySelector(".topic-pool")).toBeNull();
    await click([...container.querySelectorAll(".queue-tabs button")].find(b => b.textContent?.startsWith("进行中")));
    expect(container.querySelectorAll(".job-list article")).toHaveLength(1);
    expect(container.querySelector(".job-list .running")).not.toBeNull();
    await click(container.querySelector('nav a[href="/explore/"]'));
    expect(container.querySelector(".topic-pool")).not.toBeNull();
    expect(container.querySelector(".job-list")).toBeNull();
  });

  it("opens with Cmd+N, keeps drafts and submits only the dialog with Cmd+Enter", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    window.history.replaceState(null, "", "/explore/");
    vi.stubGlobal("fetch", vi.fn(async () => json({ ...taxonomy, articles: [], profiles: [], jobs: [], topics: [] })));
    const container = await render(<App />);
    expect(container.querySelector('header nav a[href="/explore/"]')).not.toBeNull();
    const inline = container.querySelector<HTMLTextAreaElement>('main textarea[name="repos"]')!;
    inline.value = "existing draft";
    const shortcut = async () => {
      const event = new KeyboardEvent("keydown", { key: "n", metaKey: true, cancelable: true, bubbles: true });
      await act(async () => { document.dispatchEvent(event); await settle(); });
      expect(event.defaultPrevented).toBe(true);
    };
    await shortcut();
    const dialog = container.querySelector<HTMLDialogElement>("dialog.quick-create")!;
    const input = dialog.querySelector<HTMLTextAreaElement>('textarea[name="repos"]')!;
    expect(dialog.open).toBe(true);
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute("aria-describedby")).not.toBe(inline.getAttribute("aria-describedby"));
    input.value = "https://github.com/example/project";
    await click(dialog.querySelector(".quick-create-heading button"));
    expect(dialog.open).toBe(false);
    await shortcut();
    expect(input.value).toBe("https://github.com/example/project");
    expect(dialog.querySelector('button[type="submit"]')?.getAttribute("aria-keyshortcuts")).toBe("Meta+Enter");
    expect(await pressEnter(input, { metaKey: true })).toBe(true);
    expect(dialog.open).toBe(false);
    expect(container.querySelector(".quick-create-notice")?.textContent).toContain("已提交");
    expect(inline.value).toBe("existing draft");
    expect(window.location.pathname + window.location.search).toBe("/explore/");
  });

  it("respects the inline save preference and ignores plain Enter, composition and key repeats", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    const posts: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/topics/" && init?.method === "POST") posts.push(JSON.parse(String(init.body)));
      if (url === "/api/topics/") return json({ topics: [], jobs: [] });
      return json({ ...taxonomy, articles: [], profiles: [], jobs: [] });
    }));
    const container = await render(<ExplorePage />);
    const prompt = container.querySelector<HTMLTextAreaElement>('textarea[name="prompt"]')!;
    prompt.closest("details")!.open = true;
    prompt.value = "分析架构";
    container.querySelector<HTMLInputElement>('input[name="title"]')!.value = "主题";
    const enqueue = container.querySelector<HTMLInputElement>('input[name="enqueue"]')!;
    expect(enqueue.closest("details")).toBeNull();
    await click(enqueue);
    expect(container.querySelector('button[type="submit"]')?.textContent).toContain("保存到主题池");
    expect(await pressEnter(prompt)).toBe(false);
    expect(await pressEnter(prompt, { metaKey: true, isComposing: true })).toBe(false);
    await pressEnter(prompt, { metaKey: true, repeat: true });
    expect(posts).toHaveLength(0);
    expect(await pressEnter(prompt, { metaKey: true })).toBe(true);
    expect(posts).toMatchObject([{ title: "主题", prompt: "分析架构", enqueue: false }]);
    expect(enqueue.checked).toBe(true);
    expect(container.querySelector('button[type="submit"]')?.textContent).toContain("提交研究任务");
  });

  it("submits once on the first click and shows feedback while refreshing the queue", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    const pending = deferred<Response>();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/articles/") return json({ articles: [meta], redirects: {} });
      if (url === "/api/profiles/") return json({ profiles: [] });
      if (url === "/api/taxonomy/") return json(taxonomy);
      if (url === "/api/jobs/" && method === "GET") return json({ jobs: [] });
      if (url === "/api/topics/" && method === "POST") {
        return pending.promise;
      }
      return json({ error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    window.history.replaceState(null, "", "/queue/");
    const container = await render(<App />);
    await click(container.querySelector(".page-head button"));
    const jobListCalls = () => fetchMock.mock.calls.filter(([input, init]) => String(input) === "/api/jobs/" && !init?.method).length;
    const callsBeforeSubmit = jobListCalls();
    expect(callsBeforeSubmit).toBeGreaterThan(0);

    const input = container.querySelector<HTMLTextAreaElement>('textarea[name="repos"]')!;
    const submit = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    input.value = "https://github.com/example/project";
    submit.focus();
    await click(submit);
    expect(submit.textContent).toBe("提交中…");
    expect(submit.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(submit);
    await click(submit);
    await pressEnter(input, { metaKey: true });
    const posts = fetchMock.mock.calls.filter(([input]) => input === "/api/topics/");
    expect(posts).toHaveLength(1);
    expect(JSON.parse(String(posts[0]![1]?.body))).toMatchObject({
      repos: ["https://github.com/example/project"], enqueue: true,
    });
    await act(async () => {
      pending.resolve(json({ topic: { id: "topic-1" }, job: { id: "job-new" } }, 202));
      await settle();
    });
    expect(container.querySelector(".quick-create-notice")?.textContent).toContain("已提交");
    expect(jobListCalls()).toBeGreaterThan(callsBeforeSubmit);
  });
});

describe("WKWebView-safe inline mutations", () => {
  it("has no window.confirm or window.prompt calls in the workbench or queue source", () => {
    expect(readFileSync("src/components/ArticleWorkbench.tsx", "utf8")).not.toMatch(/window\.(confirm|prompt)/);
    expect(readFileSync("src/app/queue/QueueView.tsx", "utf8")).not.toMatch(/window\.(confirm|prompt)/);
  });

  it("deletes a note through the inline two-step confirmation", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    let deleted = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/articles/article/notes/" && method === "GET") {
        return json({ notes: deleted ? [] : [noteFixture()], replies: [] });
      }
      if (url === "/api/notes/note-1/" && method === "DELETE") {
        deleted = true;
        return json({});
      }
      return json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const container = await render(<ArticleWorkbench slug="article" html='<p data-block-id="b">正文</p>' />);
    await click(container.querySelector(".drawer-toggle"));
    await click(container.querySelector(".note-actions .more-actions button"));
    await click(container.querySelector('button[aria-label^="删除笔记："]'));
    expect(container.textContent).toContain("确认删除");
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);

    await click(container.querySelector('button[aria-label^="确认删除笔记："]'));
    expect(fetchMock.mock.calls.some(([input, init]) => String(input) === "/api/notes/note-1/" && init?.method === "DELETE")).toBe(true);
    expect(container.textContent).not.toContain("笔记正文");
  });

  it("confirms deletion of one finished run, leaving active jobs and their controls intact", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    let jobs = (["failed", "done", "cancelled", "running", "queued"] as const)
      .map((status) => ({ ...jobFixture(), id: status, status }));
    const posts: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/jobs/") return json({ jobs });
      if (!init?.method) return json({ logs: [{ message: "failed log" }] });
      posts.push([url, JSON.parse(String(init.body))]);
      jobs = jobs.filter((job) => job.id !== "failed");
      return json({ deleted: true });
    }));
    const container = await render(<QueueView articleTitles={{}} />);
    expect([...container.querySelectorAll('[id^="job-delete-"]')].map(el => el.id))
      .toEqual(["job-delete-failed", "job-delete-done", "job-delete-cancelled"]);
    await click(container.querySelector("#job-log-toggle-failed"));
    const trigger = container.querySelector("#job-delete-failed")!;
    await click(trigger);
    expect(container.textContent).toContain("保留文章和笔记");
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(document.activeElement).toBe(trigger);
    expect(container.textContent).toContain("failed log");
    expect(posts).toEqual([]);
    await click(trigger);
    await click(Array.from(container.querySelectorAll("button")).find(button => button.textContent === "确认删除"));
    expect(posts).toEqual([["/api/jobs/failed/", { action: "delete" }]]);
    expect(container.textContent).not.toContain("failed log");
    expect(container.querySelectorAll("article")).toHaveLength(4);
  });

  it("submits an adjusted retry through the inline editor", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    const job = jobFixture();
    const posted: Array<{ action?: string; profileId?: string; prompt?: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/jobs/" && !init?.method) return json({ jobs: [job] });
      if (url === "/api/jobs/job-1/" && init?.method === "POST") {
        posted.push(JSON.parse(String(init.body)));
        return json({ job: { ...job, status: "queued" } });
      }
      return json({ jobs: [job] });
    });
    vi.stubGlobal("fetch", fetchMock);

    const container = await render(<QueueView articleTitles={{}} />);
    await click(Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "调整后重试"));
    const profile = container.querySelector<HTMLInputElement>("#retry-profile-job-1");
    const prompt = container.querySelector<HTMLTextAreaElement>("#retry-prompt-job-1");
    expect(profile?.value).toBe("old-profile");
    expect(prompt?.value).toBe("旧提示词");

    const inputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    const textareaSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      inputSetter.call(profile, "new-profile");
      profile!.dispatchEvent(new Event("input", { bubbles: true }));
      textareaSetter.call(prompt, "新提示词");
      prompt!.dispatchEvent(new Event("input", { bubbles: true }));
      await flush();
    });

    await click(Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "提交重试"));
    expect(posted).toEqual([{ action: "retry", profileId: "new-profile", prompt: "新提示词" }]);
    expect(container.querySelector("#retry-editor-job-1")).toBeNull();
  });

  it("links completed queue job titles and topic titles to their articles", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    const jobs: Job[] = [
      {
        ...jobFixture(),
        id: "done-gen",
        status: "done",
        error: null,
        resultJson: JSON.stringify({ slug: "difftape-guide", title: "DiffTape 源码导读" }),
      },
      {
        ...jobFixture(),
        id: "failed-gen",
        status: "failed",
        payloadJson: JSON.stringify({ title: "失败任务" }),
        resultJson: null,
      },
      {
        ...jobFixture(),
        id: "running-rewrite",
        type: "rewrite_article",
        status: "running",
        error: null,
        payloadJson: JSON.stringify({ slug: "article" }),
        resultJson: null,
      },
    ];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/jobs/") return json({ jobs });
      if (url === "/api/topics/") {
        return json({
          topics: [
            { id: "t-done", title: "已完成主题", status: "done", resultSlug: "difftape-guide", latestJobId: "done-gen", repos: [], suggestedTopics: [], suggestedTags: [], prompt: "", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
            { id: "t-backlog", title: "待研究主题", status: "backlog", resultSlug: null, latestJobId: null, repos: [], suggestedTopics: [], suggestedTags: [], prompt: "", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
          ],
          jobs,
        });
      }
      return json({ ...taxonomy, articles: [meta], profiles: [], jobs, topics: [] });
    }));

    const queue = await render(<QueueView articleTitles={{ article: "桌面文章" }} />);
    const cards = Array.from(queue.querySelectorAll(".job-list article"));
    expect(cards[0]?.querySelector("h3 a")?.getAttribute("href")).toBe("/articles/difftape-guide/");
    expect(cards[0]?.querySelector("h3 a")?.textContent).toBe("DiffTape 源码导读");
    expect(cards[1]?.querySelector("h3 a")).toBeNull();
    expect(cards[2]?.querySelector("h3 a")?.getAttribute("href")).toBe("/articles/article/");
    expect(cards[2]?.querySelector("h3 a")?.textContent).toBe("改写：桌面文章");

    const explore = await render(<ExplorePage />);
    const topicCards = Array.from(explore.querySelectorAll(".topic-pool article"));
    expect(topicCards[0]?.querySelector("h3 a")?.getAttribute("href")).toBe("/articles/difftape-guide/");
    expect(topicCards[0]?.querySelector("h3 a")?.textContent).toBe("已完成主题");
    expect(topicCards[1]?.querySelector("h3 a")).toBeNull();
  });
});

describe("Ku publish result display", () => {
  it("renders friendly Ku publish titles and clickable document links in the queue", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    const createUrl = "https://ku.baidu-int.com/knowledge/space/group/repo/created-doc";
    const updateUrl = "https://ku.baidu-int.com/knowledge/space/group/repo/doc1";
    const base = { ...jobFixture(), type: "publish_baidu_ku", status: "done" as const, error: null, finishedAt: "2026-01-01T00:01:00.000Z" };
    const jobs: Job[] = [
      {
        ...base,
        id: "ku-create",
        payloadJson: JSON.stringify({ slug: "article", mode: "create", title: "桌面文章" }),
        resultJson: JSON.stringify({ slug: "article", title: "桌面文章", mode: "create", docId: "created-doc", docUrl: createUrl }),
      },
      {
        ...base,
        id: "ku-update",
        payloadJson: JSON.stringify({ slug: "article", mode: "update", docId: "doc1" }),
        resultJson: JSON.stringify({ slug: "article", title: "桌面文章", mode: "update", docId: "doc1", docUrl: updateUrl }),
      },
    ];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/jobs/") return json({ jobs });
      return json({ logs: [] });
    }));

    const container = await render(<QueueView articleTitles={{ article: "桌面文章" }} />);
    expect(container.textContent).toContain("发布到 Ku：桌面文章");
    expect(container.textContent).toContain("重新发布到 Ku：桌面文章");
    const links = Array.from(container.querySelectorAll<HTMLAnchorElement>("a")).filter((link) => link.textContent === "查看如流文档 ↗");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([createUrl, updateUrl]);
    expect(links.every((link) => link.getAttribute("target") === "_blank" && link.getAttribute("rel") === "noreferrer")).toBe(true);
    expect(container.textContent).toContain("docId：created-doc");
    expect(container.textContent).toContain("docId：doc1");
  });

  it("switches the drawer to update mode and shows the clickable Ku link after republish completes", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    const fullUrl = "https://ku.baidu-int.com/knowledge/space/group/repo/doc1";
    const doneJob: Job = {
      ...jobFixture(),
      id: "job-ku",
      type: "publish_baidu_ku",
      status: "done",
      error: null,
      payloadJson: JSON.stringify({ slug: "article", mode: "update", docId: "doc1" }),
      resultJson: JSON.stringify({ slug: "article", title: "桌面文章", mode: "update", docId: "doc1", docUrl: fullUrl, payloadHash: "abc123" }),
      finishedAt: "2026-01-01T00:01:00.000Z",
    };
    const queuedJob = { ...doneJob, status: "queued" as const, resultJson: null, finishedAt: null };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/export/wechat-mp/prepare/")) return json({ document: { slug: "article", title: "桌面文章", markdown: "正文", assets: {} }, mermaidBlocks: [] });
      if (url.endsWith("/publish-targets/")) return json({ targets: [] });
      if (url === "/api/publish-settings/") return json({ settings: {} });
      if (url.endsWith("/publish/baidu-ku/preflight/")) {
        return json({ ok: true, canPublish: true, capabilities: { kuCli: true, python3: true, authEnv: true }, boldHazards: [], jsxWarnings: [], nonImageLocalLinks: [], diagramCount: 0, warnings: [] });
      }
      if (url.endsWith("/publish/baidu-ku/") && init?.method === "POST") return json({ job: queuedJob });
      if (url === "/api/jobs/job-ku/") return json({ job: doneJob, logs: [] });
      return json({});
    }));

    const container = await render(<ExportPublishDrawer open onClose={() => {}} slug="article" articleTitle="桌面文章" notes={[]} replies={[]} local />);
    await click(Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "如流知识库 (Ku)"));
    const input = container.querySelector<HTMLInputElement>('input[placeholder^="https://ku.baidu-int.com/knowledge/"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, fullUrl);
      input!.dispatchEvent(new Event("input", { bubbles: true }));
      await flush();
    });
    await click(Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "运行预检查"));
    await click(Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "重新发布到 Ku"));
    await act(async () => { await settle(8); });

    expect(container.textContent).toContain("已重新发布到如流知识库");
    expect(container.textContent).toContain(fullUrl);
    const openLinks = Array.from(container.querySelectorAll<HTMLAnchorElement>("a")).filter((link) => link.textContent === "打开如流文档 ↗");
    expect(openLinks.length).toBeGreaterThanOrEqual(2);
    expect(openLinks.every((link) => link.getAttribute("href") === fullUrl && link.getAttribute("target") === "_blank" && link.getAttribute("rel") === "noreferrer")).toBe(true);
    expect(container.querySelector<HTMLInputElement>('input[placeholder^="https://ku.baidu-int.com/knowledge/"]')?.value).toBe(fullUrl);
  });
});

describe("export publish entry point", () => {
  it("shows and opens the export/publish drawer when local service is enabled", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/export/wechat-mp/prepare/")) {
        return json({ document: { slug: "article", title: "桌面文章", markdown: "正文", assets: {} }, mermaidBlocks: [] });
      }
      if (url.endsWith("/publish-targets/")) return json({ targets: [] });
      if (url === "/api/publish-settings/") return json({ settings: {} });
      if (url === "/api/articles/article/notes/") return json({ notes: [], replies: [] });
      if (url === "/api/jobs/") return json({ jobs: [] });
      return json({});
    }));
    const container = await render(<ArticleWorkbench slug="article" html='<p data-block-id="b">正文</p>' articleTitle="桌面文章" />);
    const trigger = container.querySelector('button[aria-label="导出或发布本文"]');
    expect(trigger?.textContent).toContain("导出 / 发布");
    await click(trigger);
    expect(container.querySelector('[role="dialog"][aria-label="导出或发布文章：桌面文章"]')).not.toBeNull();
    expect(container.textContent).toContain("微信公众号");
    expect(container.textContent).toContain("如流知识库 (Ku)");
  });

  it("switches to X Articles, renders actions and media assets, and flags stale notes", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
    const xMarkdown = "# 桌面文章\n\n正文\n\n![本地图](assets/pic.png)\n";
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/export/x-article/prepare/")) {
        return json({ document: { slug: "article", title: "桌面文章", markdown: xMarkdown, assets: { "assets/pic.png": png } }, mermaidBlocks: [] });
      }
      if (url.includes("/export/wechat-mp/prepare/")) {
        return json({ document: { slug: "article", title: "桌面文章", markdown: "正文", assets: {} }, mermaidBlocks: [] });
      }
      if (url.endsWith("/publish-targets/")) return json({ targets: [] });
      if (url === "/api/publish-settings/") return json({ settings: {} });
      return json({});
    }));

    const container = await render(<ExportPublishDrawer open onClose={() => {}} slug="article" articleTitle="桌面文章" notes={[noteFixture()]} replies={[]} local />);
    await click(Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "X Articles"));
    await act(async () => { await settle(8); });

    expect(container.textContent).toContain("X Articles 导出");
    expect(container.textContent).toContain("打开 X Articles 编辑器 ↗");
    expect(container.textContent).toContain("复制标题");
    expect(container.textContent).toContain("复制正文到 X");
    expect(container.textContent).toContain("下载 HTML");
    expect(container.textContent).toContain("图片与图表资源（PNG）");
    expect(container.textContent).toContain("01-pic.png");
    expect(container.textContent).toContain("复制 PNG");
    expect(container.textContent).toContain("下载 PNG");
    expect(container.querySelectorAll('img[alt="本地图"]').length).toBeGreaterThanOrEqual(2);
    expect(container.textContent).not.toContain("笔记选项已变更");

    const includeNotes = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))
      .find((input) => input.parentElement?.textContent?.includes("附带文章笔记"));
    expect(includeNotes).not.toBeNull();
    await act(async () => {
      includeNotes!.click();
      await settle(4);
    });
    expect(container.textContent).toContain("笔记选项已变更；请重新生成后再复制或下载。");
  });

  it("hides export/publish controls when local service is disabled", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "0");
    vi.stubGlobal("fetch", vi.fn(async () => json({})));
    const container = await render(<ArticleWorkbench slug="article" html='<p data-block-id="b">正文</p>' articleTitle="桌面文章" />);
    expect(container.querySelector('button[aria-label="导出或发布本文"]')).toBeNull();
    expect(container.textContent).not.toContain("导出 / 发布");
    expect(container.querySelector('[aria-label^="导出或发布文章："]')).toBeNull();
  });
});

it("shows separate idle and hard deadlines for this attempt even after retries", async () => {
  vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
  const now = Date.now();
  const job = { ...jobFixture(), status: "running", attempts: 3, error: null,
    attemptStartedAt: new Date(now - 3700000).toISOString(), lastActivityAt: new Date(now - 30000).toISOString(),
    timeoutSec: 10800, idleTimeoutSec: 900 };
  vi.stubGlobal("fetch", vi.fn(async () => json({ jobs: [job] })));
  const container = await render(<QueueView articleTitles={{}} />);
  expect(container.textContent).toContain("本次已运行 01:01:40");
  expect(container.textContent).toContain("无进展倒计时 00:14:");
  expect(container.textContent).toContain("本次剩余 01:58:");
  expect(container.querySelector("time[datetime]")?.getAttribute("datetime")).toBe(job.lastActivityAt);
});

it("shows a cancellable provider wait with retry count and local schedule", async () => {
  vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
  const job = { ...jobFixture(), status: "queued", error: null, rateLimitRetries: 2, rateLimitWaitMs: 90000 };
  vi.stubGlobal("fetch", vi.fn(async () => json({ jobs: [job] })));
  const container = await render(<QueueView articleTitles={{}} />);
  expect(container.textContent).toContain("限流重试 2 次");
  expect(container.textContent).toContain("模型服务限流（429）");
  expect(container.querySelector("time[datetime]")?.getAttribute("datetime")).toBe(job.runAfter);
  expect(container.querySelector(".job-list .actions button")?.textContent).toBe("取消");
});

describe("Escape key layering", () => {
  async function pressEscape(target: EventTarget, init: KeyboardEventInit = {}) {
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init });
    await act(async () => {
      target.dispatchEvent(event);
      await settle(2);
    });
    return event;
  }

  it("closes an open MoreActions menu on Escape, and does not swallow Escape when closed", async () => {
    window.history.replaceState(null, "", "/queue/");
    const container = await render(
      <>
        <HeaderArticleBackButton fallbackHref="/" />
        <MoreActions label="更多操作">
          <button type="button" id="menu-item">菜单项</button>
        </MoreActions>
      </>,
    );
    const trigger = container.querySelector<HTMLButtonElement>(".more-actions > button")!;
    await click(trigger);
    const menuItem = container.querySelector<HTMLButtonElement>("#menu-item")!;
    menuItem.focus();

    await pressEscape(menuItem);
    expect(container.querySelector(".action-menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(window.location.pathname).toBe("/queue/");

    trigger.focus();
    const closedEscape = await pressEscape(trigger);
    expect(closedEscape.defaultPrevented).toBe(true);
    expect(window.location.pathname).toBe("/");
  });

  it("closes QueueView retryEditor on Escape and restores focus to the trigger button", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    const job = jobFixture();
    vi.stubGlobal("fetch", vi.fn(async () => json({ jobs: [job] })));
    const container = await render(<QueueView articleTitles={{}} />);
    const trigger = container.querySelector<HTMLButtonElement>(`#job-retry-adjust-${job.id}`)!;
    await click(trigger);
    expect(container.querySelector(`#retry-editor-${job.id}`)).not.toBeNull();

    await pressEscape(document, { isComposing: true });
    await pressEscape(document, { metaKey: true });
    expect(container.querySelector(`#retry-editor-${job.id}`)).not.toBeNull();

    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.appendChild(dialog);
    await pressEscape(document);
    dialog.remove();
    expect(container.querySelector(`#retry-editor-${job.id}`)).not.toBeNull();

    await pressEscape(document);
    expect(container.querySelector(`#retry-editor-${job.id}`)).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("collapses SearchForm tag drawer on Escape on Home without prematurely swallowing #q Escape", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    const container = await render(
      <SearchForm
        basePath="/"
        query={{ q: "", topics: [], tags: [], starred: false, includeNotes: false, page: 1 }}
        tags={[{ id: "sdk", label: "SDK" }]}
      />,
    );
    const toggle = container.querySelector<HTMLButtonElement>(".tag-toggle")!;
    const drawer = container.querySelector<HTMLElement>("#tag-drawer")!;
    const qInput = container.querySelector<HTMLInputElement>("#q")!;
    await click(toggle);
    expect(drawer.hidden).toBe(false);

    qInput.value = "agent";
    qInput.focus();
    await pressEscape(qInput);
    expect(qInput.value).toBe("");
    expect(drawer.hidden).toBe(false);

    toggle.focus();
    await pressEscape(toggle);
    expect(drawer.hidden).toBe(true);
    expect(document.activeElement).toBe(toggle);
  });

  it("closes QuickCreateDialog on Escape without navigating back, collapsing details first", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    window.history.replaceState(null, "", "/queue/");
    vi.stubGlobal("fetch", vi.fn(async () => json({ ...taxonomy, articles: [], profiles: [], jobs: [], topics: [] })));
    const container = await render(<SiteHeader fallbackHref="/" />);
    await click(container.querySelector(".create-trigger"));
    const dialog = container.querySelector<HTMLDialogElement>("dialog.quick-create")!;
    expect(dialog.open).toBe(true);

    const details = dialog.querySelector<HTMLDetailsElement>("details")!;
    details.open = true;
    const summary = details.querySelector("summary")!;
    summary.focus();
    await pressEscape(summary);
    expect(details.open).toBe(false);
    expect(dialog.open).toBe(true);
    expect(window.location.pathname).toBe("/queue/");

    await pressEscape(summary);
    expect(dialog.open).toBe(false);
    expect(window.location.pathname).toBe("/queue/");
  });

  it("closes ExportPublishDrawer on Escape without triggering back navigation", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    window.history.replaceState(null, "", "/articles/article/");
    const onClose = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/export/wechat-mp/prepare/")) return json({ document: { slug: "article", title: "桌面文章", markdown: "正文", assets: {} }, mermaidBlocks: [] });
      if (url.endsWith("/publish-targets/")) return json({ targets: [] });
      if (url === "/api/publish-settings/") return json({ settings: {} });
      return json({});
    }));
    const container = await render(
      <>
        <HeaderArticleBackButton fallbackHref="/" />
        <ExportPublishDrawer open onClose={onClose} slug="article" articleTitle="桌面文章" notes={[]} replies={[]} local />
      </>,
    );
    const dialog = container.querySelector<HTMLDialogElement>("dialog.export-overlay")!;
    const closeBtn = dialog.querySelector<HTMLButtonElement>("button")!;
    closeBtn.focus();

    await pressEscape(closeBtn, { metaKey: true });
    expect(onClose).not.toHaveBeenCalled();

    const event = await pressEscape(closeBtn);
    expect(event.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe("/articles/article/");
  });
});
