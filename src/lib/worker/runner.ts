import { execFile } from "node:child_process";
import { existsSync, lstatSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { importResults } from "../db";
import { ProviderRateLimit } from "../harness/rate-limit";
import { getProfile } from "../harness/profiles";
import { ArticleStore } from "../store/articles";
import { withContentPublishLock } from "../store/publish";
import { QueueStore } from "../store/queue";
import { StateStore } from "../store/state";
import type { Job } from "../store/types";
import { handlers } from "./handlers";


function systemProfile() {
  return {
    id: "system",
    adapter: "system",
    backend: { id: "system", type: "openai-compatible" as const, baseUrl: "http://127.0.0.1", apiKeyEnv: "KNOWLEDGE_SEA_UNUSED" },
    model: "system",
    timeoutSec: 1800,
    thinking: false,
    contextBudgetChars: 1,
    tools: { webSearch: { enabled: false, provider: "none" }, readUrl: { enabled: false }, mcpServers: [] },
    defaults: { language: "zh" as const, outputFormat: "system" },
  };
}

function fileStamp(path: string): string {
  const stat = statSync(path, { throwIfNoEntry: false });
  return `${path}:${stat?.mtimeMs}:${stat?.size}`;
}

function workspaceRefresh(state: StateStore) {
  let indexed = "";
  let imported = "";
  return () => withContentPublishLock(async () => {
    const articles = readdirSync("content/articles").sort()
      .filter(name => !name.startsWith("."))
      .map(name => fileStamp(join("content/articles", name, "index.md")));
    const content = [fileStamp("content/taxonomy.yml"), fileStamp("content/redirects.yml"), ...articles].join("|");
    const results = existsSync("content/results") ? readdirSync("content/results").sort()
      .filter(name => name.endsWith(".json"))
      .map(name => fileStamp(join("content/results", name))).join("|") : "";
    if (indexed !== content || imported !== results) {
      importResults(state.db, process.cwd());
      imported = results;
    }
    if (indexed !== content) {
      state.syncSearchIndex(await new ArticleStore().listArticles());
      indexed = content;
    }
  });
}

function cleanOrphanStaging(queue: QueueStore, activeIds: ReadonlySet<string> = new Set()): void {
  const research = join(process.cwd(), ".data", "research");
  if (lstatSync(research, { throwIfNoEntry: false })?.isDirectory()) {
    for (const entry of readdirSync(research, { withFileTypes: true })) {
      if (!entry.isDirectory() || activeIds.has(entry.name) || !/^[a-f0-9-]{36}$/i.test(entry.name)) continue;
      if (!queue.keepResearch(entry.name)) rmSync(join(research, entry.name), { recursive: true, force: true });
    }
  }
  const active = queue.activeJobIds();
  for (const id of activeIds) active.add(id);
  const dir = join(process.cwd(), ".data", "staging");
  try {
    for (const name of readdirSync(dir)) {
      if (!active.has(name)) rmSync(join(dir, name), { recursive: true, force: true });
    }
  } catch {
    // staging 目录尚未创建时无需清理
  }
}

export function syncJobSideEffects(state: StateStore, job: Pick<Job, "id" | "type" | "payloadJson">, status: Job["status"]): void {
  try {
    const payload = JSON.parse(job.payloadJson) as { topicId?: string; noteId?: string };
    if (status === "queued") {
      if (job.type === "generate_article" && payload.topicId) state.updateTopic(payload.topicId, { status: "queued", latestJobId: job.id });
      if (job.type === "answer_question" && payload.noteId) state.updateNote(payload.noteId, { status: "queued" });
    } else if (status === "failed" || status === "cancelled") {
      if (job.type === "generate_article" && payload.topicId) state.updateTopic(payload.topicId, { status: "failed" });
      if (job.type === "answer_question" && payload.noteId) state.updateNote(payload.noteId, { status: "open" });
    }
  } catch {}
}

export async function runJob(job: Job, queue = new QueueStore(), state = new StateStore()): Promise<boolean> {
  const handler = handlers[job.type];
  if (!handler) {
    queue.finishFailed(job.id, job.leaseOwner ?? "", `未知任务类型：${job.type}`);
    return false;
  }
  let parsed: ReturnType<(typeof handler)["payloadSchema"]["safeParse"]>;
  let profile: ReturnType<typeof getProfile>;
  try {
    parsed = handler.payloadSchema.safeParse(JSON.parse(job.payloadJson));
    if (!parsed.success) throw new Error(`任务 payload 无效：${parsed.error.message}`);
    const requestedProfile = job.type === "publish_baidu_ku" && job.profileId === "system" ? "ku-publish-default" : job.profileId;
    profile = requestedProfile === "system" ? systemProfile() : getProfile(requestedProfile);
  } catch (error) {
    queue.finishFailed(job.id, job.leaseOwner ?? "", (error as Error).message);
    return false;
  }
  const origin = new URL(profile.backend.baseUrl).origin;
  function deferIfLimited(rejection?: ProviderRateLimit) {
    const deferred = queue.applyProviderLimit(job, origin, rejection);
    if (!deferred) return false;
    syncJobSideEffects(state, job, deferred.status);
    if (deferred.status === "queued") {
      queue.appendLog(job.id, "warn", `模型服务限流（429），将在 ${deferred.runAfter} 后重试`);
    } else if (deferred.error) queue.appendLog(job.id, "error", deferred.error);
    return true;
  }
  if (profile.id !== "system" && deferIfLimited()) return false;
  const controller = new AbortController();
  let cancelled = false;
  let timeoutError = "";
  const owner = job.leaseOwner ?? "";
  const hard = profile.timeoutSec;
  const idle = profile.idleTimeoutSec;
  if (!queue.startAttempt(job.id, owner, hard, idle)) return false;
  const expire = (reason: string) => {
    if (controller.signal.aborted) return;
    timeoutError = reason;
    queue.appendLog(job.id, "warn", reason);
    controller.abort();
  };
  const timeout = setTimeout(() => expire(`任务超时（本次执行达到 ${hard}s 上限）`), hard * 1000);
  const idleTimer = idle ? setTimeout(() => expire(`任务超时（连续 ${idle}s 无进展）`), idle * 1000) : undefined;
  let activityAt: string | null = null;
  const onActivity = () => {
    if (controller.signal.aborted) return;
    idleTimer?.refresh();
    activityAt = new Date().toISOString();
  };
  const interruption = /^(?:任务超时|收到取消请求|任务租约已丢失|任务已取消)/;
  const log = (level: "info" | "warn" | "error", message: string) => {
    if ((level === "info" || (level === "warn" && !interruption.test(message))) && !controller.signal.aborted) onActivity();
    queue.appendLog(job.id, level, message);
  };
  const heartbeat = setInterval(async () => {
    const latest = queue.heartbeat(job.id, owner, activityAt ?? undefined);
    activityAt = null;
    if ((!latest || latest.cancelRequested) && !cancelled) {
      cancelled = true;
      queue.appendLog(job.id, "warn", latest?.cancelRequested ? "收到取消请求，正在停止任务" : "任务租约已丢失，正在停止本地执行");
      controller.abort();
    }
  }, 1_000);

  try {
    log("info", `开始执行 ${job.type}（profile=${job.profileId}，本次上限 ${hard}s${idle ? `，无进展上限 ${idle}s` : ""}）`);
    const result = await handler.execute({
      job,
      payload: parsed.data,
      profile,
      signal: controller.signal,
      queue,
      state,
      log,
      onActivity,
    });
    if (!queue.completeJob(job.id, owner, result)) {
      queue.finishCancelled(job.id, owner);
      const latest = queue.getJob(job.id);
      if (latest) syncJobSideEffects(state, job, latest.status);
      log("warn", "任务完成前收到取消请求或租约失效，未标记为完成");
      return false;
    }
    log("info", "任务完成");
  } catch (error) {
    const message = timeoutError || (error as Error).message;
    if (cancelled) {
      queue.finishCancelled(job.id, owner);
      syncJobSideEffects(state, job, "cancelled");
      log("warn", "任务已取消");
    } else if (!timeoutError && error instanceof ProviderRateLimit) {
      deferIfLimited(error);
    } else {
      const retryable = (error as { retryable?: boolean }).retryable !== false;
      if (timeoutError || retryable) queue.scheduleRetry({ ...job, leaseOwner: owner }, message);
      else queue.finishFailed(job.id, owner, message);
      if (!timeoutError) log("error", `任务失败：${message}`);
      const latest = queue.getJob(job.id);
      if (latest?.status === "failed") syncJobSideEffects(state, job, "failed");
    }
    if (!cancelled && (job.type === "generate_article" || job.type === "rewrite_article")) {
      rmSync(join(process.cwd(), ".data", "staging", job.id), { recursive: true, force: true });
    }
    return false;
  } finally {
    clearInterval(heartbeat);
    clearTimeout(timeout);
    clearTimeout(idleTimer);
  }

  if (job.type === "generate_article" && existsSync(".git")) {
    try {
      const { stdout } = await promisify(execFile)(process.execPath, ["scripts/sync-article.mjs", job.id]);
      log("info", stdout.trim());
    } catch (error) {
      log("warn", (error as { stdout?: string }).stdout?.trim() || "文章已发布，自动同步失败，请检查 Node.js 和 Git");
    }
  }
  return true;
}

function syncTerminalSideEffects(state: StateStore, job: Job, recovered: Job | null): void {
  if (!recovered || (recovered.status !== "failed" && recovered.status !== "cancelled")) return;
  syncJobSideEffects(state, job, recovered.status);
}

function normalizedConcurrency(value?: number): number {
  const raw = value ?? Number.parseInt(process.env.KNOWLEDGE_SEA_WORKER_CONCURRENCY ?? "", 10);
  const parsed = typeof raw === "number" && Number.isFinite(raw) ? Math.floor(raw) : 5;
  return Math.min(32, Math.max(1, parsed));
}

export function createWorkerLoop(options: { owner?: string; intervalMs?: number; concurrency?: number } = {}) {
  const owner = options.owner ?? `worker-${process.pid}`;
  const concurrency = normalizedConcurrency(options.concurrency);
  const queue = new QueueStore();
  const state = new StateStore();
  const refresh = existsSync(".git") ? workspaceRefresh(state) : undefined;
  let refreshing: Promise<void> | undefined;
  const active = new Map<string, Promise<boolean>>();
  let stopped = false;
  const intervalMs = options.intervalMs ?? 2000;

  const refill = (): void => {
    while (!stopped && active.size < concurrency) {
      let job: Job | null = null;
      try {
        job = queue.claimNext(owner);
      } catch (error) {
        console.error(error);
        break;
      }
      if (!job) break;
      const running = runJob(job, queue, state).catch((error) => {
        console.error(error);
        return false;
      });
      const tracked = running.finally(() => {
        active.delete(job.id);
        refill();
      });
      active.set(job.id, tracked);
    }
  };

  const maintenance = (): void => {
    if (stopped) return;
    if (refresh && !refreshing) {
      refreshing = refresh().catch(console.error).finally(() => { refreshing = undefined; });
    }
    try {
      queue.recoverStaleJobs(
        Date.now(),
        (stale, recovered) => syncTerminalSideEffects(state, stale, recovered),
        new Set(active.keys()),
      );
      cleanOrphanStaging(queue, new Set(active.keys()));
    } catch (error) {
      console.error(error);
    }
    refill();
  };

  const timer = setInterval(maintenance, intervalMs);
  maintenance();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await Promise.all([...active.values(), refreshing]);
    },
    owner,
    concurrency,
  };
}
