import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { getProfile } from "../harness/profiles";
import { QueueStore } from "../store/queue";
import { StateStore } from "../store/state";
import type { Job } from "../store/types";
import { handlers } from "./handlers";


function cleanOrphanStaging(queue: QueueStore): void {
  const active = queue.activeJobIds();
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
    profile = getProfile(job.profileId);
  } catch (error) {
    queue.finishFailed(job.id, job.leaseOwner ?? "", (error as Error).message);
    return false;
  }
  const controller = new AbortController();
  let cancelled = false;
  let timedOut = false;
  const owner = job.leaseOwner ?? "";
  const log = (level: "info" | "warn" | "error", message: string) => queue.appendLog(job.id, level, message);
  const heartbeat = setInterval(async () => {
    const latest = queue.heartbeat(job.id, owner);
    if ((!latest || latest.cancelRequested) && !cancelled) {
      cancelled = true;
      log("warn", latest?.cancelRequested ? "收到取消请求，正在停止任务" : "任务租约已丢失，正在停止本地执行");
      controller.abort();
    }
  }, 1_000);
  const timeout = setTimeout(() => {
    timedOut = true;
    log("error", `任务超过 ${profile.timeoutSec}s 超时上限`);
    controller.abort();
  }, profile.timeoutSec * 1000);

  try {
    log("info", `开始执行 ${job.type}（profile=${job.profileId}，超时上限 ${profile.timeoutSec}s）`);
    const result = await handler.execute({
      job,
      payload: parsed.data,
      profile,
      signal: controller.signal,
      queue,
      state,
      log,
    });
    if (!queue.completeJob(job.id, owner, result)) {
      queue.finishCancelled(job.id, owner);
      const latest = queue.getJob(job.id);
      if (latest) syncJobSideEffects(state, job, latest.status);
      log("warn", "任务完成前收到取消请求或租约失效，未标记为完成");
      return false;
    }
    log("info", "任务完成");
    return true;
  } catch (error) {
    const message = (error as Error).message;
    if (cancelled) {
      queue.finishCancelled(job.id, owner);
      syncJobSideEffects(state, job, "cancelled");
      log("warn", "任务已取消");
    } else {
      const retryable = (error as { retryable?: boolean }).retryable !== false;
      if (retryable) queue.scheduleRetry({ ...job, leaseOwner: owner }, timedOut ? `任务超时：${message}` : message);
      else queue.finishFailed(job.id, owner, message);
      log("error", `任务失败：${message}`);
      const latest = queue.getJob(job.id);
      if (latest?.status === "failed") syncJobSideEffects(state, job, "failed");
      if (job.type === "generate_article") rmSync(join(process.cwd(), ".data", "staging", job.id), { recursive: true, force: true });
    }
    return false;
  } finally {
    clearInterval(heartbeat);
    clearTimeout(timeout);
  }
}

function syncTerminalSideEffects(state: StateStore, job: Job, recovered: Job | null): void {
  if (!recovered || (recovered.status !== "failed" && recovered.status !== "cancelled")) return;
  syncJobSideEffects(state, job, recovered.status);
}

export function createWorkerLoop(options: { owner?: string; intervalMs?: number } = {}) {
  const owner = options.owner ?? `worker-${process.pid}`;
  const queue = new QueueStore();
  const state = new StateStore();
  let stopped = false;
  let busy = false;
  const intervalMs = options.intervalMs ?? 2000;
  const timer = setInterval(async () => {
    if (stopped || busy) return;
    busy = true;
    try {
      queue.recoverStaleJobs(Date.now(), (stale, recovered) => syncTerminalSideEffects(state, stale, recovered));
      cleanOrphanStaging(queue);
      const job = queue.claimNext(owner);
      if (job) await runJob(job, queue, state);
    } catch (error) {
      console.error(error);
    } finally {
      busy = false;
    }
  }, intervalMs);
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
    owner,
  };
}
