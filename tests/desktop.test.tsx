// @vitest-environment happy-dom

import { readFileSync } from "node:fs";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import Link from "../src/desktop/compat/next-link";
import { usePathname, useSearchParams } from "../src/desktop/compat/next-navigation";
import { App } from "../src/desktop/App";
import { HomePage } from "../src/desktop/pages/HomePage";
import { ArticleWorkbench } from "../src/components/ArticleWorkbench";
import { QueueView } from "../src/app/queue/QueueView";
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
  it("renders HomePage with mocked article and taxonomy APIs", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "0");
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/articles/") return json({ articles: [meta], redirects: {} });
      if (url === "/api/taxonomy/") return json(taxonomy);
      return json({ error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const container = await render(<HomePage />);
    expect(container.textContent).toContain("围绕开源软件与");
    expect(container.textContent).toContain("精选");
    expect(container.textContent).toContain("桌面文章");
    expect(document.title).toBe("KS");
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
    await click(container.querySelector('button[aria-label^="删除笔记："]'));
    expect(container.textContent).toContain("确认删除");
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);

    await click(container.querySelector('button[aria-label^="确认删除笔记："]'));
    expect(fetchMock.mock.calls.some(([input, init]) => String(input) === "/api/notes/note-1/" && init?.method === "DELETE")).toBe(true);
    expect(container.textContent).not.toContain("笔记正文");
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
});
