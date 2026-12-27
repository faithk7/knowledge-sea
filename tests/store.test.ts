import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/lib/db";
import type { Article } from "../src/lib/content/load";
import { ArticleStore } from "../src/lib/store/articles";
import { searchServer } from "../src/lib/store/search";
import { parseQuery } from "../src/lib/search";
import { QueueStore } from "../src/lib/store/queue";
import { StateStore, ftsMatchQuery, normalizeForFts } from "../src/lib/store/state";

function stores() {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  return { state: new StateStore(db), queue: new QueueStore(db) };
}

const article = (slug: string, text: string): Article => ({
  slug, title: slug, summary: "", topics: ["agents"], tags: [], language: "zh", publishedAt: "2026-01-01", recommended: false,
  related: [], updatedAt: null, html: "", markdown: text, plainText: text, headings: [],
});

describe("StateStore", () => {
  it("filters annotated articles without a keyword and includes note text in keyword search", async () => {
    const { state } = stores();
    const articles = new ArticleStore();
    articles.listArticles = async () => [article("alpha", "普通正文"), article("beta", "海洋")];
    state.createNote({ slug: "alpha", kind: "note", body: "海洋" });
    const search = (q: string) => searchServer(parseQuery(new URLSearchParams(q)), articles, state);
    expect((await search("notes=1")).items.map(a => a.slug)).toEqual(["alpha"]);
    expect((await search("notes=1&q=海洋")).total).toBe(2);
  });

  it("keeps collection membership independent of stars and cleans up deleted articles", () => {
    const { state } = stores();
    expect(state.createCollection("Reading")).toBe(true);
    expect(state.createCollection("reading", "a")).toBe(false);
    expect(state.createCollection("第二组", "a")).toBe(true);
    expect(state.setCollectionArticle("missing", "a", true)).toBe(false);
    state.setCollectionArticle("Reading", "a", true);
    state.setCollectionArticle("Reading", "a", true);
    expect(state.collections()).toEqual([{ name: "Reading", slugs: ["a"] }, { name: "第二组", slugs: ["a"] }]);
    expect(state.isStarred("a")).toBe(false);
    state.setCollectionArticle("Reading", "a", false);
    expect(state.collections()[1]?.slugs).toEqual(["a"]);
    state.deleteArticleData("a");
    expect(state.collections().map(c => c.slugs)).toEqual([[], []]);
  });

  it("stores stars, notes, replies and topics", () => {
    const { state } = stores();
    state.setStarred("a", true);
    expect(state.isStarred("a")).toBe(true);
    const note = state.createNote({ slug: "a", kind: "question", body: "为什么？", blockId: "b-x-0" });
    state.addReply({ noteId: note.id, author: "assistant", body: "因为。" });
    expect(state.listReplies([note.id])).toHaveLength(1);
    const topic = state.createTopic({ title: "T", prompt: "P", profileId: "deep-research-default", repos: ["https://github.com/a/b"] });
    state.updateTopic(topic.id, { status: "done", resultSlug: "a" });
    expect(state.getTopic(topic.id)?.resultSlug).toBe("a");
  });

  it("rebuilds FTS index and retrieves article hits through CJK-separated matching", () => {
    const { state } = stores();
    state.createNote({ slug: "note-article", kind: "note", body: "这句笔记讨论发布流水线" });
    state.syncSearchIndex([article("alpha", "知识库 深度研究"), article("note-article", "普通正文")]);
    expect(normalizeForFts("深度研究")).toBe("深 度 研 究");
    expect(ftsMatchQuery("深度研究")).toBe('"深 度 研 究"');
    expect(state.ftsLookup("知识库").some((h) => h.entityId === "alpha")).toBe(true);
    expect(state.ftsLookup("流水线").some((h) => h.entityType === "note")).toBe(true);
  });

  it("avoids rebuilding FTS when articles are unchanged and updates notes incrementally", () => {
    const { state } = stores();
    const list = [article("alpha", "知识库 深度研究")];
    expect(state.ensureSearchIndex(list)).toBe(true);
    expect(state.ensureSearchIndex(list)).toBe(false);
    const note = state.createNote({ slug: "alpha", kind: "question", body: "增量索引验证" });
    expect(state.ftsLookup("增量索引").some((h) => h.entityId === note.id)).toBe(true);
    state.addReply({ noteId: note.id, author: "assistant", body: "回答包含独特关键词星海" });
    expect(state.ftsLookup("星海").some((h) => h.entityId === note.id)).toBe(true);
    state.deleteNote(note.id);
    expect(state.ftsLookup("星海")).toHaveLength(0);
  });
});

describe("QueueStore", () => {
  it("deduplicates active idempotency keys but allows a fresh key after completion", () => {
    const { queue } = stores();
    const first = queue.enqueueJob({ type: "x", payload: {}, profileId: "p", idempotencyKey: "k" });
    expect(queue.enqueueJob({ type: "x", payload: {}, profileId: "p", idempotencyKey: "k" }).deduplicated).toBe(true);
    const claimed = queue.claimNext("w")!;
    expect(claimed.id).toBe(first.job.id);
    expect(queue.completeJob(claimed.id, "w", { ok: true })).toBe(true);
    expect(queue.enqueueJob({ type: "x", payload: {}, profileId: "p", idempotencyKey: "k" }).deduplicated).toBe(false);
  });


  it("claims distinct queued jobs when parallel worker slots refill", () => {
    const { queue } = stores();
    const first = queue.enqueueJob({ type: "a", payload: {}, profileId: "p" }).job;
    const second = queue.enqueueJob({ type: "b", payload: {}, profileId: "p" }).job;
    const third = queue.enqueueJob({ type: "c", payload: {}, profileId: "p" }).job;
    const claimed = [queue.claimNext("pool"), queue.claimNext("pool"), queue.claimNext("pool")];
    expect(new Set(claimed.map((job) => job?.id))).toEqual(new Set([first.id, second.id, third.id]));
    expect(queue.claimNext("pool")).toBeNull();
  });

  it("claims by priority, heartbeats, cancels running jobs and retries terminal jobs", () => {
    const { queue } = stores();
    queue.enqueueJob({ type: "low", payload: {}, profileId: "p", priority: 0 });
    queue.enqueueJob({ type: "high", payload: {}, profileId: "p", priority: 10 });
    const job = queue.claimNext("w")!;
    expect(job.type).toBe("high");
    expect(job.attempts).toBe(1);
    expect(queue.heartbeat(job.id, "w")?.leaseOwner).toBe("w");
    queue.cancelJob(job.id);
    expect(queue.getJob(job.id)?.cancelRequested).toBe(true);
    expect(queue.finishCancelled(job.id, "w")).toBe(true);
    expect(queue.retryJob(job.id)?.status).toBe("queued");
  });

  it("can retry a terminal job with a changed profile and payload", () => {
    const { queue } = stores();
    const { job } = queue.enqueueJob({ type: "generate_article", payload: { prompt: "旧提示词" }, profileId: "old-profile" });
    const claimed = queue.claimNext("w")!;
    queue.finishFailed(claimed.id, "w", "失败");
    const retried = queue.retryJob(job.id, { profileId: "new-profile", payloadJson: JSON.stringify({ prompt: "新提示词" }) })!;
    expect(retried.status).toBe("queued");
    expect(retried.profileId).toBe("new-profile");
    expect(JSON.parse(retried.payloadJson).prompt).toBe("新提示词");
    expect(retried.attempts).toBe(0);
  });

  it("recovers stale running jobs into retry or failed state", () => {
    const { queue } = stores();
    const { job } = queue.enqueueJob({ type: "x", payload: {}, profileId: "p", maxAttempts: 1 });
    const claimed = queue.claimNext("w", 1)!;
    expect(claimed.status).toBe("running");
    expect(queue.recoverStaleJobs(Date.now() + 1000)).toBe(1);
    const recovered = queue.getJob(job.id)!;
    expect(recovered.status).toBe("failed");
    expect(recovered.error).toContain("租约过期");
  });


  it("does not recover lease-expired jobs that are still active in this worker", () => {
    const { queue } = stores();
    const { job } = queue.enqueueJob({ type: "x", payload: {}, profileId: "p" });
    queue.claimNext("w", 1);
    expect(queue.recoverStaleJobs(Date.now() + 1000, undefined, new Set([job.id]))).toBe(0);
    expect(queue.getJob(job.id)?.status).toBe("running");
  });

  it("returns null from heartbeat when lease is lost and lists only active job ids", () => {
    const { queue } = stores();
    const first = queue.enqueueJob({ type: "x", payload: {}, profileId: "p" }).job;
    const second = queue.enqueueJob({ type: "y", payload: {}, profileId: "p" }).job;
    const claimed = queue.claimNext("worker-a")!;
    expect(claimed.id).toBe(first.id);
    expect(queue.activeJobIds()).toEqual(new Set([first.id, second.id]));
    expect(queue.heartbeat(claimed.id, "worker-b")).toBeNull();
    queue.startAttempt(claimed.id, "worker-a", 10, 5);
    expect(queue.heartbeat(claimed.id, "worker-a", "2026-01-02T03:04:05.000Z")?.leaseOwner).toBe("worker-a");
    expect(queue.getJob(claimed.id)?.lastActivityAt).toBe("2026-01-02T03:04:05.000Z");
    queue.completeJob(claimed.id, "worker-a", { ok: true });
    expect(queue.heartbeat(claimed.id, "worker-a")).toBeNull();
    expect(queue.activeJobIds()).toEqual(new Set([second.id]));
  });
});

describe("provider cooldowns", () => {
  it("keeps the longest concurrent wait, refunds leases and staggers recovery by origin", () => {
    const { queue } = stores();
    const claim = () => {
      queue.enqueueJob({ type: "generate_article", payload: {}, profileId: "p", maxAttempts: 1 });
      return queue.claimNext("worker")!;
    };
    const first = claim();
    const second = claim();
    queue.saveArticleDraft(first.id, "worker", "f", { sessionId: "id", markdown: "draft", maxTokens: 32768 });
    const waiting = queue.applyProviderLimit(first, "a", { retryAfterMs: 90_000 })!;
    expect(waiting).toMatchObject({ attempts: 0, status: "queued", leaseOwner: null, rateLimitRetries: 1, rateLimitWaitMs: 90_000 });
    expect(queue.articleDraft(first.id, "f")?.markdown).toBe("draft");
    expect(queue.applyProviderLimit(second, "a", { retryAfterMs: 5_000 })?.runAfter).toBe(waiting.runAfter);
    expect(queue.applyProviderLimit(claim(), "a")).toMatchObject({ runAfter: waiting.runAfter, rateLimitRetries: 0 });
    expect(queue.applyProviderLimit(claim(), "b")).toBeNull();
    expect(queue.cancelJob(first.id)?.status).toBe("cancelled");
    expect(queue.articleDraft(first.id, "f")).toBeUndefined();
    queue.db.exec("UPDATE provider_cooldowns SET next_ms = 0");
    expect(queue.applyProviderLimit(claim(), "a")).toBeNull();
    expect(queue.applyProviderLimit(claim(), "a")!.rateLimitWaitMs).toBeGreaterThan(0);
  });

  it("stops automatic replay after a publishing tool has already run", () => {
    const { queue } = stores();
    queue.enqueueJob({ type: "publish_baidu_ku", payload: {}, profileId: "p" });
    const result = queue.applyProviderLimit(queue.claimNext("worker")!, "a", { retryAfterMs: 47000, publishStarted: true });
    expect(result?.status).toBe("failed");
    expect(result?.error).toContain("核对 Ku 文档");
  });

  it("bounds exponential waits and resets both budgets on manual retry", () => {
    const { queue } = stores();
    const { job } = queue.enqueueJob({ type: "x", payload: {}, profileId: "p" });
    function retry(delay: number | null) {
      queue.db.exec("UPDATE jobs SET run_after = ''; DELETE FROM provider_cooldowns");
      return queue.applyProviderLimit(queue.claimNext("w")!, "origin", { retryAfterMs: delay })!;
    }
    const first = retry(null);
    expect(first.rateLimitWaitMs).toBeGreaterThanOrEqual(30000);
    expect(first.rateLimitWaitMs).toBeLessThanOrEqual(36000);
    expect(retry(null).rateLimitWaitMs - first.rateLimitWaitMs).toBeGreaterThanOrEqual(60000);
    queue.db.exec("UPDATE jobs SET rate_limit_retries = 5, rate_limit_wait_ms = 1200000");
    expect(retry(null).rateLimitWaitMs).toBe(1800000);
    expect(retry(1000).status).toBe("failed");
    expect(queue.retryJob(job.id)).toMatchObject({ rateLimitRetries: 0, rateLimitWaitMs: 0 });
    for (let i = 1; i <= 12; i++) expect(retry(1000).rateLimitRetries).toBe(i);
    expect(retry(1000).status).toBe("failed");
  });
});
