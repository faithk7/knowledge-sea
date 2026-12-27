// @vitest-environment happy-dom

import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DELETE } from "../src/app/api/articles/[slug]/route.local";
import { DeleteArticleButton } from "../src/components/DeleteArticleButton";
import * as database from "../src/lib/db";
import { migrate } from "../src/lib/db";
import { ArticleStore } from "../src/lib/store/articles";
import { deleteArticleBySlug } from "../src/lib/store/delete-article";
import { publishStagedArticle } from "../src/lib/store/publish";
import { QueueStore } from "../src/lib/store/queue";
import { StateStore } from "../src/lib/store/state";
import { createWorkerLoop } from "../src/lib/worker/runner";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

let root: string;
let db: DatabaseSync;
let state: StateStore;
let queue: QueueStore;
const created: string[] = [];
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const file = (path: string, content: string) => {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
};

const articleMarkdown = (slug: string, body: string) => `---
slug: ${slug}
title: 标题 ${slug}
summary: 摘要
topics: [agents]
tags: [setup]
language: zh
status: published
access: free
published_at: 2026-09-15
---

${body}
`;

const articleFile = (slug: string, body = "正文包含幽蓝索引词") => file(
  `content/articles/${slug}/index.md`,
  articleMarkdown(slug, body),
);

const stageArticle = (slug: string, body: string) => {
  file(`.data/staging/${slug}/index.md`, articleMarkdown(slug, body));
  return join(root, ".data", "staging", slug);
};

function stores() {
  db = new DatabaseSync(":memory:");
  migrate(db);
  state = new StateStore(db);
  queue = new QueueStore(db);
}

function count(sql: string, ...args: string[]): number {
  const row = db.prepare(sql).get(...args) as { c: number };
  return Number(row.c);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ks-delete-"));
  created.push(root);
  file("content/taxonomy.yml", "topics:\n  - {id: agents, label: Agent}\ntags:\n  - {id: setup, label: 安装}\n");
  stores();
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
  db.close();
  while (created.length > 0) rmSync(created.pop()!, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe("worker concurrency", () => {
  it("createWorkerLoop defaults to 5 concurrent jobs", async () => {
    vi.stubEnv("KNOWLEDGE_SEA_WORKER_CONCURRENCY", "");
    const getDbSpy = vi.spyOn(database, "getDb").mockReturnValue(db);
    const originalRoot = process.cwd();
    try {
      // Worker maintenance cleans staging and research directories under cwd.
      process.chdir(root);
      const worker = createWorkerLoop();
      try {
        expect(worker.concurrency).toBe(5);
      } finally {
        await worker.stop();
      }
    } finally {
      process.chdir(originalRoot);
      getDbSpy.mockRestore();
    }
  });
});

describe("deleteArticleBySlug", () => {
  it("moves the article to trash and removes stars, notes, replies, FTS rows, and topic result links", async () => {
    articleFile("delete-me");
    state.setStarred("delete-me", true);
    const note = state.createNote({ slug: "delete-me", kind: "question", body: "笔记包含珊瑚词" });
    state.addReply({ noteId: note.id, author: "assistant", body: "回复包含鲸落词" });
    const otherNote = state.createNote({ slug: "other", kind: "note", body: "其他文章的笔记" });
    const topic = state.createTopic({ title: "T", prompt: "P", profileId: "deep-research-default" });
    state.updateTopic(topic.id, { status: "done", resultSlug: "delete-me" });
    state.syncSearchIndex(await new ArticleStore(root).listArticles());

    expect(state.isStarred("delete-me")).toBe(true);
    expect(state.ftsLookup("幽蓝").some((hit) => hit.entityType === "article" && hit.entityId === "delete-me")).toBe(true);
    expect(state.ftsLookup("珊瑚").some((hit) => hit.entityType === "note" && hit.entityId === note.id)).toBe(true);

    const result = await deleteArticleBySlug("delete-me", { root, state, queue });

    expect(result.slug).toBe("delete-me");
    expect(result.trashPath.startsWith(join(root, ".data", "trash") + sep)).toBe(true);
    expect(existsSync(join(result.trashPath, "index.md"))).toBe(true);
    expect(existsSync(join(root, "content", "articles", "delete-me"))).toBe(false);
    expect(state.isStarred("delete-me")).toBe(false);
    expect(state.listNotes("delete-me")).toEqual([]);
    expect(state.listReplies([note.id])).toEqual([]);
    expect(state.getNote(otherNote.id)?.body).toBe("其他文章的笔记");
    expect(state.getTopic(topic.id)?.resultSlug).toBeNull();
    expect(count("SELECT COUNT(*) AS c FROM search_fts WHERE entity_type = 'article' AND entity_id = ?", "delete-me")).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM search_fts WHERE entity_type = 'note' AND entity_id = ?", note.id)).toBe(0);
    expect(state.ftsLookup("幽蓝").some((hit) => hit.entityId === "delete-me")).toBe(false);
    expect(state.ftsLookup("鲸落")).toEqual([]);
    expect((await new ArticleStore(root).listArticles()).map((article) => article.slug)).not.toContain("delete-me");
  });

  it("keeps reading and publishing usable when another article links to the deleted article", async () => {
    articleFile("article-a", "参见 [文章 B](/articles/article-b/)");
    articleFile("article-b");

    await deleteArticleBySlug("article-b", { root, state, queue });

    const articles = await new ArticleStore(root).listArticles();
    expect(articles.map((article) => article.slug)).toContain("article-a");
    expect(articles.map((article) => article.slug)).not.toContain("article-b");

    const staging = stageArticle("article-c", "新文章正文");
    await expect(publishStagedArticle(staging, root)).resolves.toMatchObject({ slug: "article-c" });
    expect(existsSync(join(root, "content", "articles", "article-c", "index.md"))).toBe(true);

    const broken = stageArticle("broken-article", "坏链接 [missing](/articles/definitely-missing/)");
    await expect(publishStagedArticle(broken, root)).rejects.toThrow("链接的文章 definitely-missing 不存在或未发布");
    expect(existsSync(join(root, "content", "articles", "broken-article"))).toBe(false);
    expect(existsSync(join(broken, "index.md"))).toBe(true);
  });

  it("rejects invalid slugs and path traversal with 400", async () => {
    for (const slug of ["../existing", "foo/bar", "foo\\bar", "Bad-Slug", "bad_slug"]) {
      const error = await deleteArticleBySlug(slug, { root, state, queue }).catch((cause) => cause);
      expect(error).toMatchObject({ status: 400 });
    }
  });

  it("rejects a missing article with 404", async () => {
    const error = await deleteArticleBySlug("missing", { root, state, queue }).catch((cause) => cause);
    expect(error).toMatchObject({ status: 404, message: "文章不存在" });
  });

  it("rejects article trees containing symlinks without moving them", async () => {
    articleFile("linked-article");
    file("outside.txt", "outside");
    symlinkSync(join(root, "outside.txt"), join(root, "content", "articles", "linked-article", "leak"));

    const error = await deleteArticleBySlug("linked-article", { root, state, queue }).catch((cause) => cause);

    expect(error).toMatchObject({ status: 400 });
    expect(existsSync(join(root, "content", "articles", "linked-article", "index.md"))).toBe(true);
  });

  it("rejects deletion while an answer job for one of the article notes is active", async () => {
    articleFile("busy-article");
    const note = state.createNote({ slug: "busy-article", kind: "question", body: "正在回答的问题" });
    queue.enqueueJob({ type: "answer_question", payload: { noteId: note.id }, profileId: "repo-qa-default" });

    const error = await deleteArticleBySlug("busy-article", { root, state, queue }).catch((cause) => cause);

    expect(error).toMatchObject({ status: 409 });
    expect((error as Error).message).toContain("该文章有正在执行的任务");
    expect(existsSync(join(root, "content", "articles", "busy-article", "index.md"))).toBe(true);
  });
});

describe("DELETE /api/articles/[slug]/", () => {
  it("requires the local mutation header", async () => {
    const response = await DELETE(new Request("http://local.test/api/articles/delete-me/", { method: "DELETE" }), {
      params: Promise.resolve({ slug: "delete-me" }),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "缺少本地变更请求头" });
  });
});

describe("DeleteArticleButton", () => {
  it("renders nothing in static export mode", () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "0");
    expect(renderToStaticMarkup(createElement(DeleteArticleButton, { slug: "delete-me", title: "标题" }))).toBe("");
  });

  it("renders an accessible low-profile delete button in local mode", () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    const html = renderToStaticMarkup(createElement(DeleteArticleButton, { slug: "delete-me", title: "标题" }));
    expect(html).toContain('type="button"');
    expect(html).toContain('class="linklike danger"');
    expect(html).toContain('aria-label="删除文章：标题"');
    expect(html).toContain('aria-busy="false"');
    expect(html).toContain("删除");
  });

  it("uses a two-step inline confirmation with safe focus and Escape dismissal", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    await act(async () => {
      root.render(createElement(DeleteArticleButton, { slug: "delete-me", title: "标题" }));
      await flush();
    });

    const deleteButton = container.querySelector<HTMLButtonElement>('button[aria-label="删除文章：标题"]');
    expect(deleteButton).not.toBeNull();
    await act(async () => {
      deleteButton?.click();
      await flush();
    });
    expect(container.textContent).toContain("确认删除");
    const cancelButton = container.querySelector<HTMLButtonElement>('button[aria-label="取消删除文章：标题"]');
    expect(cancelButton).not.toBeNull();
    expect(document.activeElement).toBe(cancelButton);

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await flush();
    });
    expect(container.textContent).not.toContain("确认删除");
    expect(document.activeElement).toBe(container.querySelector('button[aria-label="删除文章：标题"]'));
  });
});
