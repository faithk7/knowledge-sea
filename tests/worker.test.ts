import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, copyFileSync, existsSync, readdirSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { loadContent } from "../src/lib/content/load";
import { splitModelFrontmatter } from "../src/lib/content/frontmatter";
import { loadForJob } from "../src/lib/store/publish";
import { POST as createTopic } from "../src/app/api/topics/route.local";
import { POST as enqueueTopic } from "../src/app/api/topics/[id]/enqueue/route.local";
import { POST as createRewrite } from "../src/app/api/articles/[slug]/rewrite/route.local";
import { GET as listArticles } from "../src/app/api/articles/route.local";
import { POST as starArticle } from "../src/app/api/articles/[slug]/star/route.local";
import { POST as jobAction } from "../src/app/api/jobs/[id]/route.local";
import * as database from "../src/lib/db";
import { repoNameFromUrl } from "../src/lib/harness/mcp";
import { registerHarnessAdapter } from "../src/lib/harness/registry";
import { DeepSeekHarnessAdapter } from "../src/lib/harness/deepseek";
import type { HarnessAdapter } from "../src/lib/harness/types";
import { QueueStore } from "../src/lib/store/queue";
import { StateStore } from "../src/lib/store/state";
import { createWorkerLoop, runJob, syncJobSideEffects } from "../src/lib/worker/runner";
import { matchTaxonomyTerms, normalizeGeneratedMarkdown, resolveTagsWithTiers, resolveTaxonomyTerms, taxonomyCorpus } from "../src/lib/worker/handlers/generate-article";
import { normalizeRewriteMarkdownDetailed } from "../src/lib/worker/handlers/rewrite-article";

let mockDelayMs = 0;
let activeMockJobs = 0;
let maxActiveMockJobs = 0;
let mockGenerateSlug: ((jobId: string) => string) | null = null;
let mockGenerateTags: string[] | null = null;
let mockFailJobIds = new Set<string>();
let lastAnswerSystemPrompt = "";
let lastAnswerUserPrompt = "";

class MockAdapter implements HarnessAdapter {
  readonly id = "deepseek-harness";
  async run(req: Parameters<HarnessAdapter["run"]>[0]) {
    activeMockJobs += 1;
    maxActiveMockJobs = Math.max(maxActiveMockJobs, activeMockJobs);
    try {
      if (mockDelayMs > 0) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, mockDelayMs);
          req.signal.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); }, { once: true });
        });
      }
      if (mockFailJobIds.has(req.jobId)) throw new Error("模拟兄弟任务失败");
      if (req.jobType === "answer_question") {
        lastAnswerSystemPrompt = req.systemPrompt;
        lastAnswerUserPrompt = req.userPrompt;
        return { outputText: "这是基于上下文的回答。\n\n参考来源：文章正文", citations: [{ label: "文章正文", source: "article" }] };
      }
      if (req.jobType === "rewrite_article") {
        expect(req.systemPrompt).toContain("改写专用规则");
        expect(req.systemPrompt).toContain("可视化配可复现的核心代码片段");
        expect(req.userPrompt).toContain("改写指令");
        expect(req.articleTitle).toBe("已有文章");
        return {
          outputText: `---\nslug: wrong-slug-will-be-corrected\ntitle: 改写后的已有文章\nsummary: 改写摘要\ntopics: [agents]\ntags: [setup]\nlanguage: zh\nstatus: published\naccess: free\npublished_at: 2030-01-01\n---\n\n## 核心结论\n\n改写后的正文吸收了笔记结论。\n`,
          citations: [],
        };
      }
      expect(req.systemPrompt).toContain("单张图节点 ≤ 8 个");
      expect(req.systemPrompt).toContain("优先 `flowchart TD`（纵向）");
      expect(req.systemPrompt).toContain("3–5 张 Mermaid sequenceDiagram");
      expect(req.systemPrompt).toContain("逐节检查图解覆盖");
      expect(req.articleTitle).toBe("org/repo");
      expect(req.userPrompt).toContain("整体架构与关键技术实现");
      expect(req.userPrompt).toContain("系统架构总图");
      expect(req.userPrompt).toContain("选型与排障分开画决策图");
      const slug = mockGenerateSlug?.(req.jobId) ?? "generated-by-worker";
      const tags = mockGenerateTags ?? ["ghost-tag"];
      return {
        outputText: `---\nslug: ${slug}\ntitle: Worker 生成文章\nsummary: 摘要\ntopics: [ghost-topic]\ntags: [${tags.join(", ")}]\nlanguage: zh\nstatus: published\naccess: free\npublished_at: 2026-09-16\n---\n\n## 核心结论\n\n自动生成的正文。\n\n### 机制：请求流转\n\n\`\`\`mermaid\nflowchart TD\n    accTitle: 请求流程\n    A[请求] --> B[响应]\n\`\`\`\n`,
        citations: [],
      };
    } finally {
      activeMockJobs -= 1;
    }
  }
}
registerHarnessAdapter(new MockAdapter());

const originalRoot = resolve(process.cwd());
let root = "";
const file = (path: string, content: string) => {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
};

function setupContent() {
  file("content/taxonomy.yml", "topics:\n  - {id: agents, label: Agent}\ntags:\n  - {id: setup, label: 安装}\n");
  file("content/articles/existing/index.md", `---
slug: existing
title: 已有文章
summary: 摘要
topics: [agents]
tags: [setup]
language: zh
status: published
access: free
published_at: 2026-09-15
---

## 机制

已有正文。
`);
  mkdirSync(join(root, "config"), { recursive: true });
  copyFileSync(join(originalRoot, "config", "profiles.yml"), join(root, "config", "profiles.yml"));
}

function stores() {
  const db = new DatabaseSync(":memory:");
  database.migrate(db);
  return { state: new StateStore(db), queue: new QueueStore(db) };
}

function submitTopic(input: unknown) {
  return createTopic(new Request("http://127.0.0.1:3000/api/topics/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-knowledge-sea-mutation": "1" },
    body: JSON.stringify(input),
  }));
}

function enqueueTopicRequest(id: string) {
  return enqueueTopic(new Request(`http://127.0.0.1:3000/api/topics/${id}/enqueue/`, {
    method: "POST",
    headers: { "x-knowledge-sea-mutation": "1" },
  }), { params: Promise.resolve({ id }) });
}

function writeRepoArticle(slug: string, title: string, repoUrl: string) {
  file(`content/articles/${slug}/index.md`, `---
slug: ${slug}
title: ${title}
summary: 摘要
topics: [agents]
tags: [setup]
language: zh
status: published
access: free
published_at: 2026-09-15
source:
  origin: generated
  repos:
    - ${repoUrl}
  references: []
---

## 机制

已有正文。
`);
}

function submitRewrite(slug: string, input: unknown) {
  return createRewrite(new Request(`http://127.0.0.1:3000/api/articles/${slug}/rewrite/`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-knowledge-sea-mutation": "1" },
    body: JSON.stringify(input),
  }), { params: Promise.resolve({ slug }) });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ks-worker-"));
  setupContent();
  process.env.KNOWLEDGE_SEA_SKIP_GITHUB_TOPICS = "1";
  process.chdir(root);
});
afterEach(() => {
  mockDelayMs = 0;
  activeMockJobs = 0;
  maxActiveMockJobs = 0;
  mockGenerateSlug = null;
  mockGenerateTags = null;
  mockFailJobIds = new Set<string>();
  lastAnswerSystemPrompt = "";
  lastAnswerUserPrompt = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env.KNOWLEDGE_SEA_SKIP_GITHUB_TOPICS;
  process.chdir(originalRoot);
  rmSync(root, { recursive: true, force: true });
});

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error("等待条件超时");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("article sync", () => {
  it("lists published bulk candidates with current stars and no article bodies", async () => {
    const { state } = stores();
    vi.spyOn(database, "getDb").mockReturnValue(state.db);
    const setStar = (slug: string) => starArticle(new Request("http://localhost/", {
      method: "POST", headers: { "x-knowledge-sea-mutation": "1" }, body: JSON.stringify({ starred: true }),
    }), { params: Promise.resolve({ slug }) });
    expect((await setStar("missing")).status).toBe(404);
    expect((await setStar("existing")).status).toBe(200);
    expect(await (await listArticles()).json()).toEqual({
      articles: [{ slug: "existing", title: "已有文章", tags: ["setup"], starred: true }],
    });
  });

  function setupSync() {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" }).trim();
    git("init", "-b", "main");
    git("config", "user.name", "Worker");
    git("config", "user.email", "worker@example.test");
    git("add", "content");
    git("commit", "-m", "base");
    git("init", "--bare", "-b", "main", "remote.git");
    git("remote", "add", "origin", join(root, "remote.git"));
    git("push", "-u", "origin", "main");
    symlinkSync(join(originalRoot, "scripts"), "scripts", "dir");
    const db = database.openDatabase(join(root, ".data/knowledge-sea.db"));
    vi.spyOn(database, "getDb").mockReturnValue(db);
    return { git, db, state: new StateStore(db), queue: new QueueStore(db) };
  }

  it("deletes a failed run and its logs only after the worker finishes", async () => {
    const { state, queue } = stores();
    vi.spyOn(database, "getDb").mockReturnValue(state.db);
    const { job } = queue.enqueueJob({ type: "rewrite_article", payload: { slug: "existing" }, profileId: "p" });
    const remove = () => jobAction(new Request(`http://localhost/api/jobs/${job.id}/`, {
      method: "POST", headers: { "x-knowledge-sea-mutation": "1" }, body: JSON.stringify({ action: "delete" }),
    }), { params: Promise.resolve({ id: job.id }) });
    queue.appendLog(job.id, "info", "test");
    expect((await remove()).status).toBe(409);
    queue.claimNext("worker");
    expect((await remove()).status).toBe(409);
    expect(queue.listLogs(job.id)).toHaveLength(1);
    queue.finishFailed(job.id, "worker", "error");
    const note = state.createNote({ slug: "existing", kind: "question", body: "keep" });
    state.addReply({ noteId: note.id, author: "assistant", body: "reply", jobId: job.id });
    expect((await remove()).status).toBe(200);
    expect(state.listReplies([note.id])).toMatchObject([{ body: "reply", jobId: null }]);
    expect(queue.getJob(job.id)).toBeNull();
    expect(queue.listLogs(job.id)).toEqual([]);
    expect((await remove()).status).toBe(404);
    expect(existsSync("content/articles/existing/index.md")).toBe(true);
  });

  it("pushes only completed results to main and restores history without private state", async () => {
    const { git, db, state, queue } = setupSync();
    mockGenerateTags = ["iframe-sandbox"];
    file("private.txt", "private staged edit");
    git("add", "private.txt");
    file("content/taxonomy.yml", readFileSync("content/taxonomy.yml", "utf8") + "  - {id: local-only, label: private}\n");
    const { topic, job } = await (await submitTopic({ repos: ["github.com/org/repo"] })).json();
    queue.appendLog(job.id, "info", "private log");
    state.createNote({ slug: "existing", kind: "note", body: "private note" });
    expect(await runJob(queue.claimNext("worker")!, queue, state)).toBe(true);
    expect(queue.listLogs(job.id).at(-1)?.message).toContain("已同步至 origin/main");
    expect(git("--git-dir=remote.git", "rev-parse", "main")).toBe(git("rev-parse", "HEAD"));
    const slug = "generated-by-worker";
    const metadata = `content/results/${slug}.json`;
    expect(git("diff", "--name-only", "HEAD^", "HEAD").split("\n")).toEqual([
      `content/articles/${slug}/index.md`, metadata, "content/taxonomy.yml",
    ]);
    expect(git("show", "HEAD:content/taxonomy.yml")).not.toContain("local-only");
    expect(git("show", "HEAD:content/taxonomy.yml")).toContain("iframe-sandbox");
    expect(readFileSync("content/taxonomy.yml", "utf8")).toContain("local-only");
    expect(git("diff", "--cached", "--name-only")).toBe("private.txt");
    const snapshot = git("show", "HEAD:" + metadata);
    expect(snapshot).not.toMatch(/prompt|private|payload|repos|Mermaid/i);
    const other = stores();
    database.importResults(other.state.db, root);
    database.importResults(other.state.db, root);
    expect(other.state.listTopics()).toMatchObject([{ id: topic.id, prompt: "", status: "done", resultSlug: slug }]);
    expect(other.queue.getJob(job.id)).toMatchObject({ status: "done", resultJson: queue.getJob(job.id)?.resultJson });
    expect(other.queue.listLogs(job.id)).toEqual([]);
    expect(other.state.listNotes()).toEqual([]);
    expect(other.queue.claimNext("other")).toBeNull();
    expect(other.queue.deleteFinishedJob(job.id)).toBe(true);
    database.importResults(other.state.db, root);
    expect(other.queue.getJob(job.id)).toBeNull();
    expect(other.state.getTopic(topic.id)).toMatchObject({ latestJobId: null, resultSlug: slug });
    database.importResults(db, root);
    expect(state.getTopic(topic.id)?.prompt).toBe(topic.prompt);
    db.close();
  }, 15000);

  it.each(["branch", "ahead", "offline"])("keeps results local when %s", async (scenario) => {
    const { git, db, state, queue } = setupSync();
    const base = git("rev-parse", "HEAD");
    if (scenario === "branch") git("switch", "-c", "feature");
    if (scenario === "ahead") git("commit", "--allow-empty", "-m", "local only");
    if (scenario === "offline") git("remote", "set-url", "origin", join(root, "missing.git"));
    const before = git("rev-parse", "HEAD");
    const { job } = await (await submitTopic({ repos: ["github.com/org/repo"] })).json();
    expect(await runJob(queue.claimNext("worker")!, queue, state)).toBe(true);
    expect(queue.getJob(job.id)?.status).toBe("done");
    expect(queue.listLogs(job.id).at(-1)?.level).toBe("warn");
    expect(existsSync("content/articles/generated-by-worker/index.md")).toBe(true);
    expect(git("--git-dir=remote.git", "rev-parse", "main")).toBe(base);
    expect(git("rev-parse", scenario === "offline" ? "HEAD^" : "HEAD")).toBe(before);
    db.close();
  }, 15000);

  it("refreshes pulled results and same-slug edits while idle, skipping unchanged files", async () => {
    const { db, state, queue } = setupSync();
    const writes = vi.spyOn(StateStore.prototype, "syncSearchIndex");
    const worker = createWorkerLoop({ intervalMs: 30 });
    try {
      await waitFor(() => writes.mock.calls.length === 1);
      const now = new Date().toISOString();
      const jobId = crypto.randomUUID();
      file("content/results/existing.json", JSON.stringify({
        jobId, topicId: crypto.randomUUID(), title: "已完成", slug: "existing",
        profileId: "deep-research-default", createdAt: now, topicCreatedAt: now, finishedAt: now,
      }));
      await waitFor(() => queue.getJob(jobId)?.status === "done");
      expect(writes).toHaveBeenCalledTimes(1);
      const path = "content/articles/existing/index.md";
      file(path, readFileSync(path, "utf8") + "\n\nrefreshmarker\n");
      await waitFor(() => state.ftsLookup("refreshmarker").some(hit => hit.entityId === "existing"));
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(writes).toHaveBeenCalledTimes(2);
    } finally {
      await worker.stop();
      db.close();
    }
  });
});

describe("worker handlers", () => {
  it("answers a question, writes the assistant reply back and marks the note answered", async () => {
    const { state, queue } = stores();
    const note = state.createNote({ slug: "existing", kind: "question", body: "这个机制怎么工作？", quoteExact: "已有正文" });
    const { job } = queue.enqueueJob({ type: "answer_question", payload: { noteId: note.id }, profileId: "repo-qa-default" });
    const claimed = queue.claimNext("test-worker")!;
    expect(claimed.id).toBe(job.id);
    await expect(runJob(claimed, queue, state)).resolves.toBe(true);
    expect(queue.getJob(job.id)?.status).toBe("done");
    expect(state.getNote(note.id)?.status).toBe("answered");
    const replies = state.listReplies([note.id]);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.author).toBe("assistant");
    expect(replies[0]?.body).toContain("上下文");
  });

  it("uses concise Chinese commentary mode and keeps detached quote context", async () => {
    const { state, queue } = stores();
    const note = state.createNote({
      slug: "existing",
      kind: "note",
      body: "解释这段代码",
      blockId: "stale-block",
      quoteExact: "const answer = 42;",
      quoteRaw: "const answer = 42;\nconsole.log(answer);",
      snippetKind: "code",
      snippetLanguage: "ts",
    });
    const { job } = queue.enqueueJob({ type: "answer_question", payload: { noteId: note.id, mode: "code_commentary" }, profileId: "repo-qa-default" });
    const claimed = queue.claimNext("test-worker")!;
    await expect(runJob(claimed, queue, state)).resolves.toBe(true);
    expect(queue.getJob(job.id)?.status).toBe("done");
    expect(lastAnswerSystemPrompt).toContain("代码注释助手");
    expect(lastAnswerUserPrompt).toContain("const answer = 42;\nconsole.log(answer);");
    expect(lastAnswerUserPrompt).toContain("当前正文未找到精确匹配");
    expect(lastAnswerUserPrompt).toContain("片段类型：code");
    expect(state.getNote(note.id)?.status).toBe("answered");
  });

  it("queues a GitHub URL with a default brief, publishes the article and updates topic/search state", async () => {
    const { state, queue } = stores();
    vi.spyOn(database, "getDb").mockReturnValue(state.db);
    const response = await submitTopic({ repos: ["github.com/org/repo.git/", "https://github.com/ORG/repo/tree/main"] });
    expect(response.status).toBe(202);
    const { topic, job } = await response.json();
    expect(topic).toMatchObject({ title: "org/repo", repos: ["https://github.com/org/repo"], latestJobId: job.id });
    expect(topic.prompt).toContain("Mermaid");
    expect(topic.prompt).toContain("## 系统全景");
    expect(topic.prompt).toContain("## 核心组件逐一拆解");
    expect(topic.prompt).toContain("简体中文注释");
    expect(topic.prompt).toContain("UML 时序图");
    expect(topic.prompt).toContain("设计与实践");
    expect(topic.prompt).toContain("只列「### 相关高星 GitHub 仓库」和「### 相关深度文章与官方资料」两组");
    expect(topic.prompt).not.toContain("### 目标仓库与核心源码");
    const duplicate = await submitTopic({ repos: ["https://github.com/org/repo/tree/main"] });
    expect(await duplicate.json()).toMatchObject({ deduplicated: true, job: { id: job.id } });
    expect(state.listTopics()).toHaveLength(1);
    const claimed = queue.claimNext("test-worker")!;
    await expect(runJob(claimed, queue, state)).resolves.toBe(true);
    expect(queue.getJob(job.id)?.status).toBe("done");
    expect(state.getTopic(topic.id)?.status).toBe("done");
    expect(JSON.parse(queue.getJob(job.id)!.resultJson!)).toEqual({ slug: "generated-by-worker", title: "Worker 生成文章" });
    expect(state.getTopic(topic.id)?.resultSlug).toBe("generated-by-worker");
    expect(existsSync(join(root, "content", "articles", "generated-by-worker", "index.md"))).toBe(true);
    expect(state.ftsLookup("自动生成").some((h) => h.entityId === "generated-by-worker")).toBe(true);
  });

  it("preserves custom research fields and rejects URLs without a GitHub repository", async () => {
    const { state, queue } = stores();
    vi.spyOn(database, "getDb").mockReturnValue(state.db);
    for (const repos of [["https://github.com/org"], ["https://github.com.evil.example/org/repo"], []]) {
      expect((await submitTopic({ repos })).status).toBe(400);
    }
    const input = { title: "自定义主题", prompt: "我自己的分析要求", enqueue: false };
    const response = await submitTopic(input);
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ topic: { title: input.title, prompt: input.prompt, status: "backlog" }, job: null });
    expect(state.listTopics()).toHaveLength(1);
    expect(queue.listJobs()).toHaveLength(0);
  });

  it("normalizes GitHub repo identity case-insensitively across URL variants", () => {
    const variants = [
      "https://github.com/Owner/Repo",
      "http://github.com/owner/repo/",
      "https://www.github.com/OWNER/repo.git",
      "github.com/owner/repo/tree/main?version=1#readme",
      "https://github.com/owner/repo/blob/main/README.md",
    ];
    expect(variants.map((url) => repoNameFromUrl(url))).toEqual(variants.map(() => "owner/repo"));
    expect(repoNameFromUrl("https://github.com.evil/owner/repo")).toBeNull();
    expect(repoNameFromUrl("https://user@github.com/owner/repo")).toBeNull();
    expect(repoNameFromUrl("https://github.com:444/owner/repo")).toBeNull();
  });

  it("rejects a repo URL that already has a published article using canonical matching", async () => {
    const { state, queue } = stores();
    vi.spyOn(database, "getDb").mockReturnValue(state.db);
    writeRepoArticle("existing", "已有仓库文章", "https://github.com/Owner/Repo/tree/main");

    const response = await submitTopic({ title: "换个题目", prompt: "换个要求", repos: ["https://www.github.com/owner/repo.git/"] });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: "仓库 owner/repo 已生成文章《已有仓库文章》，请直接阅读或使用改写功能",
      duplicateRepo: "https://github.com/owner/repo",
      existingArticle: { slug: "existing", title: "已有仓库文章" },
    });
    expect(state.listTopics()).toHaveLength(0);
    expect(queue.listJobs()).toHaveLength(0);
  });

  it("allows generation again after the previously published article is deleted", async () => {
    const { state } = stores();
    vi.spyOn(database, "getDb").mockReturnValue(state.db);
    writeRepoArticle("existing", "已有仓库文章", "https://github.com/org/repo");
    expect((await submitTopic({ repos: ["https://github.com/ORG/REPO"] })).status).toBe(409);

    rmSync(join(root, "content", "articles", "existing"), { recursive: true, force: true });
    const response = await submitTopic({ repos: ["https://github.com/org/repo.git"] });
    expect(response.status).toBe(202);
    expect(state.listTopics()).toHaveLength(1);
  });

  it("rejects a different request for a repo already covered by an active generate job", async () => {
    const { state, queue } = stores();
    vi.spyOn(database, "getDb").mockReturnValue(state.db);
    const first = await submitTopic({ repos: ["https://github.com/Owner/Repo"] });
    expect(first.status).toBe(202);
    const firstData = await first.json();

    const conflict = await submitTopic({
      title: "换一个研究主题",
      prompt: "换一个研究要求",
      repos: ["http://www.github.com/owner/repo.git/"],
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({
      duplicateRepo: "https://github.com/owner/repo",
      existingJob: { id: firstData.job.id, status: "queued" },
    });
    expect(state.listTopics()).toHaveLength(1);
    expect(queue.listJobs()).toHaveLength(1);
  });

  it("allows generation again after prior jobs failed or were cancelled", async () => {
    const { state, queue } = stores();
    vi.spyOn(database, "getDb").mockReturnValue(state.db);
    const first = await submitTopic({ repos: ["https://github.com/org/repo"] });
    const firstData = await first.json();
    const claimed = queue.claimNext("test-worker")!;
    expect(claimed.id).toBe(firstData.job.id);
    expect(queue.finishFailed(claimed.id, "test-worker", "模拟失败")).toBe(true);

    const afterFailure = await submitTopic({ title: "失败后重试", prompt: "不同要求", repos: ["https://github.com/ORG/REPO.git"] });
    expect(afterFailure.status).toBe(202);
    const secondData = await afterFailure.json();
    expect(queue.cancelJob(secondData.job.id)?.status).toBe("cancelled");

    const afterCancel = await submitTopic({ title: "取消后重试", prompt: "另一个要求", repos: ["http://www.github.com/org/repo/tree/main?x=1#readme"] });
    expect(afterCancel.status).toBe(202);
    expect(state.listTopics()).toHaveLength(3);
  });

  it("rejects piling duplicate repos into backlog", async () => {
    const { state } = stores();
    vi.spyOn(database, "getDb").mockReturnValue(state.db);
    const first = await submitTopic({ title: "仓库主题", prompt: "要求", enqueue: false, repos: ["https://github.com/Owner/Repo/"] });
    expect(first.status).toBe(201);

    const duplicate = await submitTopic({ title: "另一个主题", prompt: "另一个要求", enqueue: false, repos: ["www.github.com/owner/repo.git"] });
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toMatchObject({
      duplicateRepo: "https://github.com/owner/repo",
      existingTopic: { title: "仓库主题" },
    });
    expect(state.listTopics()).toHaveLength(1);
  });

  it("blocks enqueueing a backlog topic when another active job covers the repo", async () => {
    const { state, queue } = stores();
    vi.spyOn(database, "getDb").mockReturnValue(state.db);
    const backlog = await submitTopic({ title: "待研究仓库", prompt: "要求", enqueue: false, repos: ["https://github.com/org/repo"] });
    expect(backlog.status).toBe(201);
    const backlogData = await backlog.json();
    const direct = await submitTopic({ title: "直接生成", prompt: "不同要求", repos: ["https://github.com/ORG/repo.git"] });
    expect(direct.status).toBe(202);
    const directData = await direct.json();

    const response = await enqueueTopicRequest(backlogData.topic.id);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      duplicateRepo: "https://github.com/org/repo",
      existingJob: { id: directData.job.id, status: "queued" },
    });
    expect(state.getTopic(backlogData.topic.id)?.status).toBe("backlog");
    expect(queue.listJobs()).toHaveLength(1);
  });

  it("blocks enqueueing a backlog topic when a published article covers the repo", async () => {
    const { state, queue } = stores();
    vi.spyOn(database, "getDb").mockReturnValue(state.db);
    const backlog = await submitTopic({ title: "待研究仓库", prompt: "要求", enqueue: false, repos: ["https://github.com/org/repo"] });
    const backlogData = await backlog.json();
    writeRepoArticle("repo-article", "仓库已写", "https://github.com/ORG/repo.git");

    const response = await enqueueTopicRequest(backlogData.topic.id);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      duplicateRepo: "https://github.com/org/repo",
      existingArticle: { slug: "repo-article", title: "仓库已写" },
    });
    expect(state.getTopic(backlogData.topic.id)?.status).toBe("backlog");
    expect(queue.listJobs()).toHaveLength(0);
  });

  it("observes cancellation while a job is running and marks it cancelled", async () => {
    mockDelayMs = 5000;
    const { state, queue } = stores();
    const note = state.createNote({ slug: "existing", kind: "question", body: "会被取消的问题" });
    const { job } = queue.enqueueJob({ type: "answer_question", payload: { noteId: note.id }, profileId: "repo-qa-default" });
    const claimed = queue.claimNext("test-worker")!;
    const running = runJob(claimed, queue, state);
    await new Promise((resolve) => setTimeout(resolve, 100));
    queue.cancelJob(job.id);
    await expect(running).resolves.toBe(false);
    expect(queue.getJob(job.id)?.status).toBe("cancelled");
    expect(state.getNote(note.id)?.status).toBe("open");
  });

  it.each([["pause", "无进展"], ["keep-progressing", "本次执行达到 2s"]])("resumes interrupted research after %s", async (instruction, reason) => {
    const config = join(root, "config", "profiles.yml");
    const binary = join(originalRoot, "tests/fixtures/dsh-checkpoint.cjs");
    writeFileSync(config, readFileSync(config, "utf8").replace("binary: dsh", "binary: " + binary)
      .replace("idle_timeout_sec: 900", "idle_timeout_sec: 1")
      .replace("timeout_sec: 10800", "timeout_sec: 2"));
    const { state, queue } = stores();
    const { job } = queue.enqueueJob({ type: "rewrite_article", profileId: "deep-research-default", payload: { slug: "existing", instruction, useDeepWiki: false } });
    const adapter = new DeepSeekHarnessAdapter();
    vi.spyOn(MockAdapter.prototype, "run").mockImplementation(async req => ({ citations: [], ...await adapter.run(req) }));
    const run = () => runJob(queue.claimNext("worker")!, queue, state);
    expect(await run()).toBe(false);
    expect(queue.getJob(job.id)).toMatchObject({ status: "queued", error: expect.stringContaining(reason), attemptStartedAt: null });
    expect(queue.listLogs(job.id).filter(l => l.message.includes("任务超时"))).toHaveLength(1);
    expect(JSON.stringify(queue.listLogs(job.id))).not.toContain("checkpoint-session");
    expect(JSON.stringify(queue.listLogs(job.id))).not.toContain("DSH：收到正文片段");
    state.db.prepare("UPDATE jobs SET run_after = created_at WHERE id = ?").run(job.id);
    expect(await run()).toBe(true);
    const done = queue.getJob(job.id)!;
    expect(done.attempts).toBe(2);
    expect(Date.parse(done.attemptStartedAt!)).toBeGreaterThan(Date.parse(done.startedAt!));
    expect(queue.keepResearch(job.id)).toBe(false);
  });

  it("resumes diagram repair without repeating completed research or flaky GitHub topic fetches", async () => {
    const config = join(root, "config", "profiles.yml");
    const binary = join(originalRoot, "tests/fixtures/dsh-checkpoint.cjs");
    writeFileSync(config, readFileSync(config, "utf8").replace("binary: dsh", "binary: " + binary));
    process.env.KNOWLEDGE_SEA_SKIP_GITHUB_TOPICS = "0";
    writeRepoArticle("existing", "已有文章", "https://github.com/org/repo");
    let topicFetches = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      topicFetches += 1;
      if (topicFetches > 1) throw new Error("flaky GitHub topics");
      return new Response(JSON.stringify({ topics: ["mcp-server"] }), { status: 200 });
    }));
    const { state, queue } = stores();
    const { job } = queue.enqueueJob({ type: "rewrite_article", profileId: "deep-research-default", payload: { slug: "existing", instruction: "pause-repair", useDeepWiki: false } });
    const adapter = new DeepSeekHarnessAdapter();
    let repairs = 0;
    vi.spyOn(MockAdapter.prototype, "run").mockImplementation(async req => {
      if (req.jobType !== "repair_diagrams") return { citations: [], ...await adapter.run(req) };
      if (++repairs === 1) throw new Error("interrupted");
      const [{ line }] = JSON.parse(req.userPrompt);
      return { citations: [], outputText: JSON.stringify([{ line, title: "提交", kind: "activity", nodes: ["校验", "提交"], edges: [[0, 1, "通过"]] }]) };
    });
    const run = () => runJob(queue.claimNext("worker")!, queue, state);
    expect(await run()).toBe(false);
    state.db.prepare("UPDATE jobs SET run_after = created_at WHERE id = ?").run(job.id);
    expect(await run()).toBe(true);
    expect(queue.listLogs(job.id).some(l => l.message.includes("已恢复补图前的完整草稿"))).toBe(true);
    expect(topicFetches).toBe(1);
    expect(queue.keepResearch(job.id)).toBe(false);
  });

  it("preserves repair checkpoint after permanent validation failure so manual retry resumes from draft", async () => {
    const config = join(root, "config", "profiles.yml");
    const binary = join(originalRoot, "tests/fixtures/dsh-checkpoint.cjs");
    writeFileSync(config, readFileSync(config, "utf8").replace("binary: dsh", "binary: " + binary));
    const { state, queue } = stores();
    const { job } = queue.enqueueJob({ type: "rewrite_article", profileId: "deep-research-default", payload: { slug: "existing", instruction: "pause-repair", useDeepWiki: false } });
    const adapter = new DeepSeekHarnessAdapter();
    let researchCalls = 0;
    let repairs = 0;
    vi.spyOn(MockAdapter.prototype, "run").mockImplementation(async req => {
      if (req.jobType !== "repair_diagrams") {
        researchCalls += 1;
        return { citations: [], ...await adapter.run(req) };
      }
      repairs += 1;
      if (repairs <= 4) return { citations: [], outputText: "[]" };
      const [{ line }] = JSON.parse(req.userPrompt);
      return { citations: [], outputText: JSON.stringify([{ line, title: "提交", kind: "activity", nodes: ["校验", "提交"], edges: [[0, 1, "通过"]] }]) };
    });
    const run = () => runJob(queue.claimNext("worker")!, queue, state);
    expect(await run()).toBe(false);
    expect(researchCalls).toBe(1);
    expect(repairs).toBe(4);
    expect(queue.getJob(job.id)?.status).toBe("failed");
    expect(queue.getJob(job.id)?.error).toContain("Markdown 校验失败");
    const checkpoint = state.db.prepare("SELECT repair_source AS repairSource FROM article_drafts WHERE job_id = ?").get(job.id) as { repairSource: string | null } | undefined;
    expect(checkpoint?.repairSource).toBeTruthy();
    queue.retryJob(job.id);
    expect(await run()).toBe(true);
    expect(researchCalls).toBe(1);
    expect(queue.getJob(job.id)?.status).toBe("done");
  });

  it("repairs invalid Mermaid blocks before publishing without failing the job", async () => {
    const { state, queue } = stores();
    const topic = state.createTopic({ title: "MermaidFix", prompt: "Explain", profileId: "deep-research-default" });
    queue.enqueueJob({ type: "generate_article", profileId: topic.profileId, payload: { topicId: topic.id, title: "MermaidFix", prompt: "Explain" } });
    const badMermaid = 'flowchart TD\n  accTitle: 坏图\n  A@{ img: "https://example.com/p.png" } --> B';
    const fixedMermaid = "flowchart TD\n  accTitle: 修好的图\n  A[客户端] --> B[服务端]";
    const seenReasons: string[] = [];
    vi.spyOn(MockAdapter.prototype, "run").mockImplementation(async req => {
      if (req.jobType === "generate_article") {
        return { outputText: `## 总览\n\n\`\`\`mermaid\n${badMermaid}\n\`\`\`\n`, citations: [] };
      }
      const items = JSON.parse(req.userPrompt) as Array<{ line: number; error: string }>;
      seenReasons.push(items[0]!.error);
      return { outputText: JSON.stringify([{ line: items[0]!.line, source: fixedMermaid }]), citations: [] };
    });
    expect(await runJob(queue.claimNext("w")!, queue, state)).toBe(true);
    expect(seenReasons[0]).toContain("img/icon");
    const article = readFileSync("content/articles/mermaidfix/index.md", "utf8");
    expect(article).toContain("修好的图");
    expect(article).not.toContain("@{ img:");
  });

  it("preserves mindmap accTitle, raw generic text, indentation, sends previousError, and saves checkpoint on zero gaps", async () => {
    const { state, queue } = stores();
    const topic = state.createTopic({ title: "MindmapFix", prompt: "Explain", profileId: "deep-research-default" });
    queue.enqueueJob({ type: "generate_article", profileId: topic.profileId, payload: { topicId: topic.id, title: "MindmapFix", prompt: "Explain" } });
    let seenPreviousError: string | undefined;
    vi.spyOn(MockAdapter.prototype, "run").mockImplementation(async req => {
      if (req.jobType === "generate_article") {
        return {
          outputText: "- 概念图\n  ```mermaid\n  mindmap\n    accTitle: 核心职责\n    root((系统))\n    ::icon(fa fa-book)\n  ```\n",
          citations: [],
        };
      }
      const items = JSON.parse(req.userPrompt) as Array<{ line: number; previousError?: string }>;
      if (items[0]?.previousError) {
        seenPreviousError = items[0].previousError;
        return {
          outputText: JSON.stringify([{
            line: items[0].line,
            source: "mindmap\n  accTitle: 核心职责\n  root((系统))\n    Map<K, V>\n    执行",
          }]),
          citations: [],
        };
      }
      return {
        outputText: JSON.stringify([{
          line: items[0]!.line,
          source: "mindmap\n  accTitle: 核心职责\n  root((系统))\n  ::icon(fa fa-bug)",
        }]),
        citations: [],
      };
    });
    expect(await runJob(queue.claimNext("w")!, queue, state)).toBe(true);
    expect(seenPreviousError).toContain("icon");
    const article = readFileSync("content/articles/mindmapfix/index.md", "utf8");
    expect(article).toContain("  ```mermaid\n  mindmap\n    accTitle: 核心职责");
    expect(article).toContain("Map<K, V>");
    expect(article).not.toContain("#60;");

    const failTopic = state.createTopic({ title: "ZeroGapFail", prompt: "Explain", profileId: "deep-research-default" });
    const failJob = queue.enqueueJob({ type: "generate_article", profileId: failTopic.profileId, payload: { topicId: failTopic.id, title: "ZeroGapFail", prompt: "Explain" } }).job;
    vi.spyOn(MockAdapter.prototype, "run").mockResolvedValueOnce({
      outputText: "## 总览\n\n短正文。\n\n<script>alert(1)</script>\n",
      citations: [],
    });
    expect(await runJob(queue.claimNext("w")!, queue, state)).toBe(false);
    expect(queue.getJob(failJob.id)?.status).toBe("failed");
    const cp = state.db.prepare("SELECT repair_source AS repairSource FROM article_drafts WHERE job_id = ?").get(failJob.id) as { repairSource: string | null } | undefined;
    expect(cp?.repairSource).toContain("短正文。");
  });

  it("aborts an over-time job and schedules it for retry instead of blocking forever", async () => {
    mockDelayMs = 5000;
    const config = join(root, "config", "profiles.yml");
    const { readFileSync } = await import("node:fs");
    writeFileSync(config, readFileSync(config, "utf8").replace("timeout_sec: 120", "timeout_sec: 1"));
    const { state, queue } = stores();
    const note = state.createNote({ slug: "existing", kind: "question", body: "会超时的问题" });
    const { job } = queue.enqueueJob({ type: "answer_question", payload: { noteId: note.id }, profileId: "repo-qa-default" });
    const claimed = queue.claimNext("test-worker")!;
    const started = Date.now();
    await expect(runJob(claimed, queue, state)).resolves.toBe(false);
    expect(Date.now() - started).toBeLessThan(4000);
    expect(queue.getJob(job.id)?.status).toBe("queued");
    expect(queue.getJob(job.id)?.error).toContain("任务超时");
  });

  it("syncs topic and note status when queued jobs are cancelled or failed jobs are retried", () => {
    const { state, queue } = stores();
    const topic = state.createTopic({ title: "T", prompt: "P", profileId: "deep-research-default", status: "queued" });
    const topicJob = queue.enqueueJob({ type: "generate_article", payload: { topicId: topic.id }, profileId: "deep-research-default" }).job;
    const cancelledTopicJob = queue.cancelJob(topicJob.id)!;
    syncJobSideEffects(state, cancelledTopicJob, cancelledTopicJob.status);
    expect(state.getTopic(topic.id)?.status).toBe("failed");

    const retriedTopicJob = queue.retryJob(topicJob.id)!;
    syncJobSideEffects(state, retriedTopicJob, retriedTopicJob.status);
    expect(state.getTopic(topic.id)?.status).toBe("queued");

    const note = state.createNote({ slug: "existing", kind: "question", body: "Q", status: "queued" });
    const noteJob = queue.enqueueJob({ type: "answer_question", payload: { noteId: note.id }, profileId: "repo-qa-default" }).job;
    const cancelledNoteJob = queue.cancelJob(noteJob.id)!;
    syncJobSideEffects(state, cancelledNoteJob, cancelledNoteJob.status);
    expect(state.getNote(note.id)?.status).toBe("open");
  });
  it("runs queued jobs concurrently up to the configured limit and refills freed slots", async () => {
    mockDelayMs = 100;
    const { state, queue } = stores();
    vi.spyOn(database, "getDb").mockReturnValue(state.db);
    const jobs: Array<{ id: string }> = [];
    for (let i = 0; i < 3; i++) {
      const note = state.createNote({ slug: "existing", kind: "question", body: `并发问题 ${i}` });
      jobs.push(queue.enqueueJob({ type: "answer_question", payload: { noteId: note.id }, profileId: "repo-qa-default", maxAttempts: 1 }).job);
    }
    const worker = createWorkerLoop({ owner: "pool-worker", intervalMs: 10, concurrency: 2 });
    try {
      await waitFor(() => jobs.every((job) => queue.getJob(job.id)?.status === "done"));
    } finally {
      await worker.stop();
    }
    expect(maxActiveMockJobs).toBe(2);
    expect(activeMockJobs).toBe(0);
    expect(jobs.map((job) => queue.getJob(job.id)?.status)).toEqual(["done", "done", "done"]);
  });

  it("cancels one pooled job without cancelling its sibling", async () => {
    mockDelayMs = 1000;
    const { state, queue } = stores();
    vi.spyOn(database, "getDb").mockReturnValue(state.db);
    const noteA = state.createNote({ slug: "existing", kind: "question", body: "取消我" });
    const noteB = state.createNote({ slug: "existing", kind: "question", body: "让我跑完" });
    const first = queue.enqueueJob({ type: "answer_question", payload: { noteId: noteA.id }, profileId: "repo-qa-default", maxAttempts: 1 }).job;
    const second = queue.enqueueJob({ type: "answer_question", payload: { noteId: noteB.id }, profileId: "repo-qa-default", maxAttempts: 1 }).job;
    const worker = createWorkerLoop({ owner: "pool-worker", intervalMs: 10, concurrency: 2 });
    try {
      await waitFor(() => activeMockJobs === 2);
      queue.cancelJob(first.id);
      await waitFor(
        () => queue.getJob(first.id)?.status === "cancelled" && queue.getJob(second.id)?.status === "done",
        4000,
      );
    } finally {
      await worker.stop();
    }
    expect(state.getNote(noteA.id)?.status).toBe("open");
    expect(state.getNote(noteB.id)?.status).toBe("answered");
    expect(state.listReplies([noteB.id])).toHaveLength(1);
  });


  it("fails one pooled job without failing its sibling", async () => {
    mockDelayMs = 120;
    const { state, queue } = stores();
    vi.spyOn(database, "getDb").mockReturnValue(state.db);
    const noteA = state.createNote({ slug: "existing", kind: "question", body: "让我失败" });
    const noteB = state.createNote({ slug: "existing", kind: "question", body: "让我完成" });
    const first = queue.enqueueJob({ type: "answer_question", payload: { noteId: noteA.id }, profileId: "repo-qa-default", maxAttempts: 1 }).job;
    const second = queue.enqueueJob({ type: "answer_question", payload: { noteId: noteB.id }, profileId: "repo-qa-default", maxAttempts: 1 }).job;
    mockFailJobIds = new Set([first.id]);
    const worker = createWorkerLoop({ owner: "pool-worker", intervalMs: 10, concurrency: 2 });
    try {
      await waitFor(() => queue.getJob(first.id)?.status === "failed" && queue.getJob(second.id)?.status === "done");
    } finally {
      await worker.stop();
    }
    expect(maxActiveMockJobs).toBe(2);
    expect(queue.getJob(first.id)?.error).toContain("模拟兄弟任务失败");
    expect(state.getNote(noteB.id)?.status).toBe("answered");
    expect(state.listReplies([noteB.id])).toHaveLength(1);
  });

  it("publishes distinct generate_article jobs in parallel without corrupting content or search index", async () => {
    mockDelayMs = 80;
    const { state, queue } = stores();
    const prompt = "整体架构与关键技术实现；系统架构总图；选型与排障分开画决策图";
    const enqueueGenerate = () => {
      const topic = state.createTopic({ title: "org/repo", prompt, profileId: "deep-research-default" });
      return queue.enqueueJob({
        type: "generate_article",
        payload: { topicId: topic.id, title: "org/repo", prompt, repos: ["https://github.com/org/repo"], suggestedTopics: ["agents"], suggestedTags: ["setup"] },
        profileId: "deep-research-default",
        maxAttempts: 1,
      }).job;
    };
    const first = enqueueGenerate();
    const second = enqueueGenerate();
    const slugs = new Map([[first.id, "parallel-a"], [second.id, "parallel-b"]]);
    mockGenerateSlug = (jobId) => slugs.get(jobId) ?? "parallel-x";
    const claimedA = queue.claimNext("pool-worker")!;
    const claimedB = queue.claimNext("pool-worker")!;
    await expect(Promise.all([runJob(claimedA, queue, state), runJob(claimedB, queue, state)])).resolves.toEqual([true, true]);
    expect(maxActiveMockJobs).toBe(2);
    expect(existsSync(join(root, "content", "articles", "parallel-a", "index.md"))).toBe(true);
    expect(existsSync(join(root, "content", "articles", "parallel-b", "index.md"))).toBe(true);
    expect(readdirSync(join(root, "content", "articles")).filter((name) => name.startsWith(".publish-"))).toEqual([]);
    const hits = state.ftsLookup("自动生成").map((hit) => hit.entityId);
    expect(hits).toEqual(expect.arrayContaining(["parallel-a", "parallel-b"]));
  });

  it("serializes same-slug generate_article publishes so exactly one job wins", async () => {
    mockDelayMs = 80;
    mockGenerateSlug = () => "colliding-slug";
    const { state, queue } = stores();
    const prompt = "整体架构与关键技术实现；系统架构总图；选型与排障分开画决策图";
    const enqueueGenerate = () => {
      const topic = state.createTopic({ title: "org/repo", prompt, profileId: "deep-research-default" });
      return queue.enqueueJob({
        type: "generate_article",
        payload: { topicId: topic.id, title: "org/repo", prompt, repos: ["https://github.com/org/repo"], suggestedTopics: ["agents"], suggestedTags: ["setup"] },
        profileId: "deep-research-default",
        maxAttempts: 1,
      }).job;
    };
    const first = enqueueGenerate();
    const second = enqueueGenerate();
    const claimedA = queue.claimNext("pool-worker")!;
    const claimedB = queue.claimNext("pool-worker")!;
    const results = await Promise.all([runJob(claimedA, queue, state), runJob(claimedB, queue, state)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const finalStates = [queue.getJob(first.id)!, queue.getJob(second.id)!];
    expect(finalStates.filter((job) => job.status === "done")).toHaveLength(1);
    expect(finalStates.filter((job) => job.status === "failed")).toHaveLength(1);
    expect(finalStates.find((job) => job.status === "failed")?.error).toContain("已存在");
    expect(existsSync(join(root, "content", "articles", "colliding-slug", "index.md"))).toBe(true);
    expect(readdirSync(join(root, "content", "articles")).filter((name) => name.startsWith(".publish-"))).toEqual([]);
    expect(state.ftsLookup("自动生成").filter((hit) => hit.entityId === "colliding-slug")).toHaveLength(1);
  });

  it("accepts a default rewrite without rendering or validating unrelated articles", async () => {
    const { state, queue } = stores();
    vi.spyOn(database, "getDb").mockReturnValue(state.db);
    file("content/articles/broken-unrelated/index.md", `---
slug: broken-unrelated
title: 坏文章
summary: 摘要
topics: [ghost-topic]
tags: []
language: zh
status: published
access: free
published_at: 2026-09-15
---

坏正文。
`);
    const started = performance.now();
    const response = await submitRewrite("existing", {});
    expect(performance.now() - started).toBeLessThan(200);
    expect(response.status).toBe(202);
    expect(queue.listJobs()).toHaveLength(1);
    const { job } = await response.json();
    expect(JSON.parse(job.payloadJson)).toMatchObject({ instruction: "", noteIds: [] });
  });

  it("rejects a rewrite with only notes that do not belong to the article", async () => {
    const { state, queue } = stores();
    vi.spyOn(database, "getDb").mockReturnValue(state.db);
    const foreign = state.createNote({ slug: "other-article", kind: "note", body: "不属于本文" });
    const response = await submitRewrite("existing", { instruction: "", noteIds: [foreign.id] });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("所选笔记或问答不可用");
    expect(queue.listJobs()).toHaveLength(0);
  });

  it.each(["", "# 模型标题\n\n"])("repairs a legacy article once with prefix %j", async (prefix) => {
    const { state, queue } = stores();
    vi.spyOn(database, "getDb").mockReturnValue(state.db);
    const original = readFileSync(join(originalRoot, "tests/fixtures/leaked-frontmatter.md"), "utf8")
      .replace("---\nslug: model-slug", `${prefix}---\nslug: model-slug`);
    const path = "content/articles/legacy/index.md";
    file(path, original);
    const content = await loadContent(root);
    expect(content.errors).toEqual([]);
    expect(content.articles.find((a) => a.slug === "legacy")).toMatchObject({ title: "原始标题", summary: "恢复摘要" });
    expect(readFileSync(path, "utf8")).toBe(original);
    expect((await submitRewrite("existing", {})).status).toBe(202);
    expect(await runJob(queue.claimNext("test-worker")!, queue, state)).toBe(true);
    await loadForJob(vi.fn());
    const backups = readdirSync(".data/revisions/legacy");
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(".data/revisions/legacy", backups[0]!), "utf8")).toBe(original);
    const repaired = readFileSync(path, "utf8");
    expect(repaired).not.toContain("model-slug");
    expect(repaired.endsWith(original.slice(original.indexOf("# 原始标题")))).toBe(true);
    expect((await loadContent(root)).errors).toEqual([]);
  });

  it.each([
    ["manual article", "origin: generated", "origin: manual"],
    ["unrelated header", "summary: 'slug: model-slug", "summary: 'other"],
    ["prose before the heading", "# 原始标题", "前言\n\n# 原始标题"],
  ])("leaves %s untouched and fails once before calling the model", async (_, from, to) => {
    const { state, queue } = stores();
    vi.spyOn(database, "getDb").mockReturnValue(state.db);
    const original = readFileSync(join(originalRoot, "tests/fixtures/leaked-frontmatter.md"), "utf8").replace(from, to);
    const path = "content/articles/legacy/index.md";
    file(path, original);
    await submitRewrite("existing", {});
    const claimed = queue.claimNext("test-worker")!;
    expect(await runJob(claimed, queue, state)).toBe(false);
    expect(queue.getJob(claimed.id)).toMatchObject({ status: "failed", attempts: 1 });
    expect(maxActiveMockJobs).toBe(0);
    expect(readFileSync(path, "utf8")).toBe(original);
    expect(existsSync(".data/revisions/legacy")).toBe(false);
  });

  it("deduplicates, executes, publishes, indexes and optionally resolves notes for an in-place rewrite", async () => {
    const { state, queue } = stores();
    vi.spyOn(database, "getDb").mockReturnValue(state.db);
    const note = state.createNote({ slug: "existing", kind: "note", body: "这里应补充结论", quoteExact: "已有正文" });
    state.addReply({ noteId: note.id, author: "assistant", body: "笔记结论：先解释不变量。" });
    const input = { instruction: "融入笔记结论", noteIds: [note.id], markNotesResolved: true };
    const response = await submitRewrite("existing", input);
    expect(response.status).toBe(202);
    const firstData = await response.json();
    expect(firstData.job).toMatchObject({ type: "rewrite_article", profileId: "deep-research-default" });
    expect(firstData.deduplicated).toBe(false);

    const duplicate = await submitRewrite("existing", { instruction: "另一条指令", noteIds: [] });
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toMatchObject({ deduplicated: true, job: { id: firstData.job.id } });
    expect(queue.listJobs()).toHaveLength(1);

    const claimed = queue.claimNext("test-worker")!;
    await expect(runJob(claimed, queue, state)).resolves.toBe(true);
    const done = queue.getJob(firstData.job.id)!;
    expect(done.status).toBe("done");
    expect(JSON.parse(done.resultJson!)).toMatchObject({ slug: "existing", title: "改写后的已有文章", resolvedCount: 1 });

    const rewritten = join(root, "content", "articles", "existing", "index.md");
    const text = (await import("node:fs")).readFileSync(rewritten, "utf8");
    expect(text).toContain("改写后的正文吸收了笔记结论");
    expect(text).toContain("slug: existing");
    expect(text).toContain("published_at: 2026-09-15");
    expect(text).toContain("updated_at:");
    expect(text).not.toContain("2030-01-01");

    const backupPath = JSON.parse(done.resultJson!).backupPath as string;
    expect(backupPath).toContain(join(".data", "revisions", "existing"));
    expect(existsSync(backupPath)).toBe(true);
    expect((await import("node:fs")).readFileSync(backupPath, "utf8")).toContain("已有正文");
    expect(state.ftsLookup("改写后的正文").some((hit) => hit.entityId === "existing")).toBe(true);
    expect(state.getNote(note.id)?.status).toBe("resolved");
  });

  it("resolves tags through existing taxonomy, GitHub topics, and the strong generated-tag standard", () => {
    const taxonomy = {
      topics: [
        { id: "agents", label: "Agent" },
        { id: "mcp", label: "MCP 与工具协议" },
      ],
      tags: [
        { id: "setup", label: "安装配置" },
        { id: "protocol", label: "协议规范" },
      ],
    };
    const resolution = resolveTagsWithTiers(
      ["agents", "ai", "tool", "ghost-tag", "v2", "a-b-c-d", "iframe-sandbox", "postmessage-rpc"],
      ["setup"],
      ["protocol", "mcp-server", "ai", "tool"],
      taxonomy,
      "",
    );
    expect(resolution.tags).toEqual(["setup", "protocol", "mcp-server", "iframe-sandbox", "postmessage-rpc"]);
    expect(resolution.newTerms).toEqual([
      { id: "mcp-server", label: "MCP Server" },
      { id: "iframe-sandbox", label: "Iframe Sandbox" },
      { id: "postmessage-rpc", label: "Postmessage RPC" },
    ]);
  });

  it("adopts GitHub topics, auto-registers accepted new tags, and publishes them", async () => {
    process.env.KNOWLEDGE_SEA_SKIP_GITHUB_TOPICS = "0";
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe("https://api.github.com/repos/org/repo");
      return new Response(JSON.stringify({ topics: ["mcp-server", "ai", "tool"] }), { status: 200 });
    }));
    mockGenerateTags = ["agents", "ai", "tool", "ghost-tag", "v2", "a-b-c-d", "iframe-sandbox", "postmessage-rpc"];
    const { state, queue } = stores();
    const prompt = "整体架构与关键技术实现；系统架构总图；选型与排障分开画决策图";
    const topic = state.createTopic({ title: "org/repo", prompt, profileId: "deep-research-default" });
    const job = queue.enqueueJob({
      type: "generate_article",
      payload: { topicId: topic.id, title: "org/repo", prompt, repos: ["https://github.com/org/repo"], suggestedTopics: ["agents"], suggestedTags: ["setup"] },
      profileId: "deep-research-default",
      maxAttempts: 1,
    }).job;
    const claimed = queue.claimNext("test-worker")!;
    await expect(runJob(claimed, queue, state)).resolves.toBe(true);

    const published = readFileSync(join(root, "content", "articles", "generated-by-worker", "index.md"), "utf8");
    for (const tag of ["setup", "mcp-server", "iframe-sandbox", "postmessage-rpc"]) {
      expect(published).toContain(`- ${tag}`);
    }
    const publishedFrontmatter = parseYaml(/^---\n([\s\S]*?)\n---/.exec(published)![1]!) as { tags: string[] };
    for (const rejected of ["ai", "tool", "ghost-tag", "v2", "a-b-c-d", "agents"]) {
      expect(publishedFrontmatter.tags).not.toContain(rejected);
    }
    const taxonomy = parseYaml(readFileSync(join(root, "content", "taxonomy.yml"), "utf8")) as { tags: Array<{ id: string; label: string }> };
    expect(taxonomy.tags).toEqual(expect.arrayContaining([
      { id: "mcp-server", label: "MCP Server" },
      { id: "iframe-sandbox", label: "Iframe Sandbox" },
      { id: "postmessage-rpc", label: "Postmessage RPC" },
    ]));
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });

  it("preserves included notes after a successful rewrite even when clearNotes is true", async () => {
    const { state, queue } = stores();
    vi.spyOn(database, "getDb").mockReturnValue(state.db);
    const note = state.createNote({ slug: "existing", kind: "note", body: "这条笔记处理后保留", quoteExact: "已有正文" });
    const response = await submitRewrite("existing", { instruction: "融入笔记结论", noteIds: [note.id], markNotesResolved: true, clearNotes: true });
    expect(response.status).toBe(202);
    const data = await response.json();
    const claimed = queue.claimNext("test-worker")!;
    await expect(runJob(claimed, queue, state)).resolves.toBe(true);
    const done = queue.getJob(data.job.id)!;
    expect(done.status).toBe("done");
    expect(JSON.parse(done.resultJson!)).toMatchObject({ slug: "existing", resolvedCount: 1, clearedCount: 0 });
    expect(state.getNote(note.id)?.status).toBe("resolved");
    expect(existsSync(join(root, "content", "articles", "existing", "index.md"))).toBe(true);
  });

  it("matches normalized labels/case and falls back to content-scored topics and tags instead of defaulting blindly", () => {
    const taxonomy = {
      topics: [
        { id: "kimi-code", label: "Kimi Code" },
        { id: "mcp", label: "MCP 与工具协议" },
        { id: "agent-ui", label: "Agent UI 与交互协议" },
      ],
      tags: [
        { id: "setup", label: "安装配置" },
        { id: "protocol", label: "协议规范" },
        { id: "sandbox", label: "沙箱与安全" },
        { id: "typescript", label: "TypeScript" },
      ],
    };

    expect(matchTaxonomyTerms(["MCP 与工具协议", "agent_ui", "ghost-topic"], taxonomy.topics)).toEqual(["mcp", "agent-ui"]);
    expect(matchTaxonomyTerms(["协议规范", "TypeScript", "ghost-tag"], taxonomy.tags)).toEqual(["protocol", "typescript"]);

    const corpus = taxonomyCorpus(
      "MCP Apps Sandbox Transport",
      "基于 TypeScript 实现的 MCP 协议与沙箱中继",
      ["https://github.com/modelcontextprotocol/ext-apps"],
      "PostMessageTransport 负责 protocol 校验与 sandbox 隔离。",
    );
    expect(resolveTaxonomyTerms(["ghost-topic"], [], taxonomy.topics, corpus, 2, 2, true)).toEqual(["mcp"]);
    expect(resolveTaxonomyTerms(["ghost-tag"], [], taxonomy.tags, corpus, 3, 5, false)).toEqual(["sandbox", "typescript", "protocol"]);

    const normalized = normalizeGeneratedMarkdown(
      `---\nslug: mcp-ext-apps\ntitle: MCP Apps Architecture\nsummary: MCP protocol sandbox runtime\ntopics: [ghost-topic]\ntags: [ghost-tag]\n---\n\n## 核心结论\n\n基于 TypeScript 的 MCP protocol 与 sandbox 设计。\n`,
      { topicId: "t1", title: "MCP Apps Architecture", prompt: "研究", repos: ["https://github.com/modelcontextprotocol/ext-apps"], suggestedTopics: [], suggestedTags: [] },
      "deep-research-default",
      taxonomy,
    );
    expect(normalized).toContain("topics:\n  - mcp");
    expect(normalized).not.toContain("kimi-code");
    expect(normalized).toContain("- protocol");
    expect(normalized).toContain("- sandbox");
    expect(normalized).toContain("- typescript");
  });

  it("extracts a clean body intro summary instead of leaking the generated prompt", () => {
    const taxonomy = { topics: [{ id: "mcp", label: "MCP" }], tags: [] };
    const leakedPrompt = "请深入分析所关联的 GitHub 仓库，写一篇面向开发者的「高密度可视化 + 可复现核心代码」源码导读。";
    const normalized = normalizeGeneratedMarkdown(
      `# 核心结论\n\n先给结论，再展开证据链。\n\n- **UI 是可寻址资源，而非工具返回值。** 工具通过 ui:// URI 指向模板资源。\n`,
      { topicId: "t1", title: "modelcontextprotocol/ext-apps", prompt: leakedPrompt, repos: [], suggestedTopics: [], suggestedTags: [] },
      "deep-research-default",
      taxonomy,
    );
    expect(normalized).not.toContain("请深入分析所关联的 GitHub 仓库");
    expect(normalized).toContain("UI 是可寻址资源，而非工具返回值。");
  });

});

function singleFrontmatterBody(markdown: string): string {
  expect(markdown.startsWith("---\n")).toBe(true);
  expect(markdown.split(/\r?\n/).filter((line) => line === "---")).toHaveLength(2);
  const closing = markdown.indexOf("\n---\n");
  expect(closing).toBeGreaterThan(0);
  return markdown.slice(closing + 5);
}

describe("frontmatter normalization regression", () => {
  it("recognizes reordered article fields after a title without stripping ordinary dividers", () => {
    const body = "# 标题\n\n---\nslug: 示例\n---\n\n正文";
    expect(splitModelFrontmatter(body).body).toBe(body);
    expect(splitModelFrontmatter("# 模型标题\r\n\r\n---\r\ntitle: 导读\r\nslug: demo\r\nsummary: 摘要\r\n---\r\n正文")).toEqual({
      frontmatter: { title: "导读", slug: "demo", summary: "摘要" }, body: "正文",
    });
  });

  it("keeps the opening section when a horizontal rule follows an unclosed header", () => {
    const body = "# 标题\n\n开头。\n\n---\n\n结尾。";
    expect(splitModelFrontmatter(`---\ntitle: 标题\n\n${body}`).body).toBe(body);
  });

  const taxonomy = {
    topics: [{ id: "agents", label: "Agent" }],
    tags: [{ id: "setup", label: "安装配置" }],
  };

  it("generate normalization strips malformed, fenced, unclosed, and duplicate frontmatter", () => {
    const payload = {
      topicId: "topic-1",
      title: "Fallback Title",
      prompt: "研究",
      repos: [],
      suggestedTopics: ["agents"],
      suggestedTags: ["setup"],
    };
    const cases = [
      `# 模型标题\n\n---\n\nslug: papermorph\ntitle: 源码导读\nsummary: 导读摘要\n---\n\n## 核心结论\n\n正文落点。`,
      `---\nslug: valid\ntitle: Valid Title\nsummary: 摘要\ntopics: [agents]\ntags: [setup]\n---\n\n正文落点。\n`,
      `---\nslug: malformed\ntitle: Malformed Title\nsummary: bad: colon\ntopics: [agents]\ntags: [setup]\n---\n\n正文落点。\n`,
      `\`\`\`markdown\n---\nslug: fenced\ntitle: Fenced Title\nsummary: 摘要\ntopics: [agents]\ntags: [setup]\n---\n\n正文落点。\n\`\`\`\n`,
      `---\nslug: first\ntitle: First Title\nsummary: 第一份摘要\ntopics: [agents]\ntags: [setup]\n---\n---\nslug: second\ntitle: Second Title\nsummary: 第二份摘要\ntopics: [agents]\ntags: [setup]\n---\n\n正文落点。\n`,
      `研究进度：核对完成。\n\n---\nslug: unclosed\ntitle: Unclosed Title\nsummary: 摘要\ntopics: [agents]\ntags: [setup]\n\n## 核心结论\n\n正文落点。\n`,
    ];

    for (const output of cases) {
      const markdown = normalizeGeneratedMarkdown(output, payload, "deep-research-default", taxonomy);
      const body = singleFrontmatterBody(markdown);
      expect(body).toContain("正文落点。");
      expect(body).not.toContain("slug:");
      expect(body).not.toContain("topics:");
      expect(body).not.toContain("研究进度");
    }
  });

  it("rewrite normalization strips malformed, fenced, and duplicate frontmatter while preserving identity", () => {
    const article: Parameters<typeof normalizeRewriteMarkdownDetailed>[1] = {
      slug: "existing",
      title: "旧标题",
      summary: "旧摘要",
      topics: ["agents"],
      tags: ["setup"],
      language: "zh",
      publishedAt: "2026-09-15T00:00:00.000Z",
      recommended: false,
      related: [],
      updatedAt: null,
      source: {
        origin: "generated",
        profile: "deep-research-default",
        repos: [],
        references: ["https://example.com/old"],
        generated_at: "2026-09-15T00:00:00.000Z",
      },
      html: "",
      markdown: "",
      plainText: "",
      headings: [],
    };
    const cases = [
      `---\nslug: wrong\ntitle: Rewrite Title\nsummary: 改写摘要\ntopics: [agents]\ntags: [setup]\n---\n\n改写正文落点。\n`,
      `---\nslug: wrong\ntitle: Rewrite Title\nsummary: bad: colon\ntopics: [agents]\ntags: [setup]\n---\n\n改写正文落点。\n`,
      `\`\`\`yaml\n---\nslug: wrong\ntitle: Rewrite Title\nsummary: 改写摘要\ntopics: [agents]\ntags: [setup]\n---\n\n改写正文落点。\n\`\`\`\n`,
      `---\nslug: wrong\ntitle: First Rewrite\nsummary: 第一份摘要\ntopics: [agents]\ntags: [setup]\n---\n---\nslug: wrong-again\ntitle: Second Rewrite\nsummary: 第二份摘要\ntopics: [agents]\ntags: [setup]\n---\n\n改写正文落点。\n`,
    ];

    for (const output of cases) {
      const normalized = normalizeRewriteMarkdownDetailed(output, article, "deep-research-default", taxonomy);
      const body = singleFrontmatterBody(normalized.markdown);
      expect(body).toContain("改写正文落点。");
      expect(body).not.toContain("slug:");
      expect(normalized.markdown).toContain("slug: existing");
      expect(normalized.markdown).toContain("updated_at:");
    }
  });
});

it("repairs a generated long paragraph before publishing without replacing its prose", async () => {
  const { state, queue } = stores();
  const topic = state.createTopic({ title: "Requests", prompt: "Explain", profileId: "deep-research-default" });
  queue.enqueueJob({ type: "generate_article", profileId: topic.profileId, payload: { topicId: topic.id, title: "Requests", prompt: "Explain" } });
  const prose = "客户端把请求提交到调度器。".repeat(13);
  const run = vi.spyOn(MockAdapter.prototype, "run").mockImplementation(async req => {
    if (req.jobType === "generate_article") {
      expect(req.systemPrompt).toContain("先图后文");
      return { outputText: "## 提交请求\n\n" + prose, citations: [] };
    }
    expect(req.jobType).toBe("repair_diagrams");
    const [gap] = JSON.parse(req.userPrompt);
    expect(gap.text).toBe(prose);
    const chart = { line: gap.line, kind: "sequence", title: "谁接收请求", nodes: ["客户端", "调度器"], edges: [[0, 1, "提交"]] };
    return { outputText: JSON.stringify([chart]), citations: [] };
  });
  expect(await runJob(queue.claimNext("w")!, queue, state)).toBe(true);
  expect(run).toHaveBeenCalledTimes(2);
  const article = readFileSync("content/articles/requests/index.md", "utf8");
  expect(article).toContain("sequenceDiagram\n  accTitle: 谁接收请求");
  expect(article).toContain("```\n\n" + prose);
});

it("shares 429 cooldowns across profiles after restart, then recovers without using an ordinary retry", async () => {
  const { ProviderRateLimit } = await import("../src/lib/harness/rate-limit");
  const adapter = vi.spyOn(MockAdapter.prototype, "run").mockRejectedValueOnce(new ProviderRateLimit(61000));
  const path = join(root, "restart.db");
  let db = database.openDatabase(path);
  let queue = new QueueStore(db);
  let state = new StateStore(db);
  const ask = (profileId: string) => {
    const note = state.createNote({ slug: "existing", kind: "question", body: "Q" });
    queue.enqueueJob({ type: "answer_question", payload: { noteId: note.id }, profileId, maxAttempts: 1 });
    return queue.claimNext("w")!;
  };
  const first = ask("repo-qa-default");
  expect(await runJob(first, queue, state)).toBe(false);
  db.close();
  db = database.openDatabase(path);
  queue = new QueueStore(db);
  state = new StateStore(db);
  const second = ask("deep-research-default");
  expect(await runJob(second, queue, state)).toBe(false);
  expect(adapter).toHaveBeenCalledTimes(1);
  expect(queue.getJob(first.id)).toMatchObject({ rateLimitRetries: 1, attempts: 0, rateLimitWaitMs: 61000 });
  expect(queue.getJob(second.id)?.runAfter).toBe(queue.getJob(first.id)?.runAfter);
  queue.cancelJob(second.id);
  db.exec("UPDATE jobs SET run_after = ''; UPDATE provider_cooldowns SET next_ms = 0");
  expect(await runJob(queue.claimNext("w")!, queue, state)).toBe(true);
  expect(queue.getJob(first.id)).toMatchObject({ attempts: 1, status: "done" });
  db.close();
});
