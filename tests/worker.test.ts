import { mkdirSync, mkdtempSync, rmSync, writeFileSync, copyFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as createTopic } from "../src/app/api/topics/route.local";
import * as database from "../src/lib/db";
import { registerHarnessAdapter } from "../src/lib/harness/registry";
import type { HarnessAdapter } from "../src/lib/harness/types";
import { QueueStore } from "../src/lib/store/queue";
import { StateStore } from "../src/lib/store/state";
import { runJob, syncJobSideEffects } from "../src/lib/worker/runner";

let mockDelayMs = 0;

class MockAdapter implements HarnessAdapter {
  readonly id = "deepseek-harness";
  async run(req: Parameters<HarnessAdapter["run"]>[0]) {
    if (mockDelayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, mockDelayMs);
        req.signal.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); }, { once: true });
      });
    }
    if (req.jobType === "answer_question") {
      return { outputText: "这是基于上下文的回答。\n\n参考来源：文章正文", citations: [{ label: "文章正文", source: "article" }] };
    }
    expect(req.systemPrompt).toContain("尽量少于 12 个节点");
    expect(req.systemPrompt).toContain("3–5 张 Mermaid sequenceDiagram");
    expect(req.systemPrompt).toContain("逐节检查图解覆盖");
    expect(req.articleTitle).toBe("org/repo");
    expect(req.userPrompt).toContain("整体架构与关键技术实现");
    expect(req.userPrompt).toContain("系统架构总图");
    expect(req.userPrompt).toContain("选型与排障分开画决策图");
    return {
      outputText: `---\nslug: generated-by-worker\ntitle: Worker 生成文章\nsummary: 摘要\ntopics: [ghost-topic]\ntags: [ghost-tag]\nlanguage: zh\nstatus: published\naccess: free\npublished_at: 2026-09-16\n---\n\n## 核心结论\n\n自动生成的正文。\n\n### 机制：请求流转\n\n\`\`\`mermaid\nflowchart TD\n    accTitle: 请求流程\n    A[请求] --> B[响应]\n\`\`\`\n`,
      citations: [],
    };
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

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ks-worker-"));
  setupContent();
  process.chdir(root);
});
afterEach(() => {
  mockDelayMs = 0;
  vi.restoreAllMocks();
  process.chdir(originalRoot);
  rmSync(root, { recursive: true, force: true });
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

  it("queues a GitHub URL with a default brief, publishes the article and updates topic/search state", async () => {
    const { state, queue } = stores();
    vi.spyOn(database, "getDb").mockReturnValue(state.db);
    const response = await submitTopic({ repos: ["github.com/org/repo.git/"] });
    expect(response.status).toBe(202);
    const { topic, job } = await response.json();
    expect(topic).toMatchObject({ title: "org/repo", repos: ["https://github.com/org/repo"], latestJobId: job.id });
    expect(topic.prompt).toContain("Mermaid");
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
});
