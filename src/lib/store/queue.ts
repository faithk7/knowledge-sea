import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getDb } from "../db";
import type { Job, JobLog, JobStatus } from "./types";

const [recordLimit, deferJob, reserveSlot] = readFileSync(join(process.cwd(), "src/lib/db/rate-limit.sql"), "utf8").split(";");

type Row = Record<string, unknown>;
const now = () => new Date().toISOString();

function jobRow(row: Row): Job {
  return {
    id: String(row.id),
    type: String(row.type),
    idempotencyKey: row.idempotency_key == null ? null : String(row.idempotency_key),
    profileId: String(row.profile_id),
    payloadJson: String(row.payload_json),
    resultJson: row.result_json == null ? null : String(row.result_json),
    status: row.status as JobStatus,
    priority: Number(row.priority),
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    rateLimitRetries: Number(row.rate_limit_retries),
    rateLimitWaitMs: Number(row.rate_limit_wait_ms),
    attemptStartedAt: row.attempt_started_at == null ? null : String(row.attempt_started_at),
    lastActivityAt: row.last_activity_at == null ? null : String(row.last_activity_at),
    timeoutSec: row.timeout_sec == null ? null : Number(row.timeout_sec),
    idleTimeoutSec: row.idle_timeout_sec == null ? null : Number(row.idle_timeout_sec),
    runAfter: String(row.run_after),
    leaseOwner: row.lease_owner == null ? null : String(row.lease_owner),
    leaseExpiresAt: row.lease_expires_at == null ? null : String(row.lease_expires_at),
    cancelRequested: Number(row.cancel_requested) === 1,
    error: row.error == null ? null : String(row.error),
    createdAt: String(row.created_at),
    startedAt: row.started_at == null ? null : String(row.started_at),
    finishedAt: row.finished_at == null ? null : String(row.finished_at),
  };
}

function logRow(row: Row): JobLog {
  return {
    id: Number(row.id),
    jobId: String(row.job_id),
    level: String(row.level),
    message: String(row.message),
    createdAt: String(row.created_at),
  };
}

export function backoffMs(attempts: number): number {
  return [30_000, 120_000, 600_000][Math.min(Math.max(attempts, 1), 3) - 1]!;
}

export type ArticleDraft = { sessionId: string; markdown: string; maxTokens: number; repairSource?: string | null };

export class QueueStore {
  constructor(readonly db: DatabaseSync = getDb()) {}

  enqueueJob(input: {
    type: string;
    payload: unknown;
    profileId: string;
    idempotencyKey?: string;
    priority?: number;
    maxAttempts?: number;
    runAfter?: string;
  }): { job: Job; deduplicated: boolean } {
    if (input.idempotencyKey) {
      const active = this.db
        .prepare("SELECT * FROM jobs WHERE idempotency_key = ? AND status IN ('queued', 'running') LIMIT 1")
        .get(input.idempotencyKey) as Row | undefined;
      if (active) return { job: jobRow(active), deduplicated: true };
    }

    const id = randomUUID();
    const ts = now();
    try {
      this.db
        .prepare(
          `INSERT INTO jobs (id, type, idempotency_key, profile_id, payload_json, status, priority, max_attempts, run_after, created_at)
           VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.type,
          input.idempotencyKey ?? null,
          input.profileId,
          JSON.stringify(input.payload),
          input.priority ?? 0,
          input.maxAttempts ?? 3,
          input.runAfter ?? ts,
          ts,
        );
      return { job: this.getJob(id)!, deduplicated: false };
    } catch (error) {
      if (input.idempotencyKey && /UNIQUE/i.test((error as Error).message)) {
        const active = this.db
          .prepare("SELECT * FROM jobs WHERE idempotency_key = ? AND status IN ('queued', 'running') LIMIT 1")
          .get(input.idempotencyKey) as Row | undefined;
        if (active) return { job: jobRow(active), deduplicated: true };
      }
      throw error;
    }
  }

  findActiveByIdempotency(key: string): Job | null {
    const row = this.db
      .prepare("SELECT * FROM jobs WHERE idempotency_key = ? AND status IN ('queued', 'running') LIMIT 1")
      .get(key) as Row | undefined;
    return row ? jobRow(row) : null;
  }

  getJob(id: string): Job | null {
    const row = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as Row | undefined;
    return row ? jobRow(row) : null;
  }

  articleDraft(id: string, fingerprint: string): ArticleDraft | undefined {
    return this.db.prepare("SELECT session_id AS sessionId, markdown, max_tokens AS maxTokens, repair_source AS repairSource FROM article_drafts WHERE job_id = ? AND fingerprint = ?")
      .get(id, fingerprint) as ArticleDraft | undefined;
  }

  saveRepairSource(id: string, owner: string, fingerprint: string, source: string) {
    this.db.prepare(`INSERT INTO article_drafts (job_id, fingerprint, session_id, markdown, max_tokens, repair_source)
      SELECT id, ?, '', '', 0, ? FROM jobs
      WHERE id = ? AND lease_owner = ? AND status = 'running' AND cancel_requested = 0
      ON CONFLICT(job_id) DO UPDATE SET fingerprint = excluded.fingerprint, repair_source = excluded.repair_source`)
      .run(fingerprint, source, id, owner);
  }

  clearRepairSource(id: string, owner: string) {
    this.db.prepare(`UPDATE article_drafts SET repair_source = NULL WHERE job_id = ? AND EXISTS
      (SELECT 1 FROM jobs WHERE id = job_id AND lease_owner = ? AND status = 'running')`)
      .run(id, owner);
  }

  saveArticleDraft(id: string, owner: string, fingerprint: string, draft: ArticleDraft) {
    const saved = this.db.prepare(`INSERT OR REPLACE INTO article_drafts (job_id, fingerprint, session_id, markdown, max_tokens)
      SELECT id, ?, ?, ?, ? FROM jobs WHERE id = ? AND lease_owner = ? AND status = 'running' AND cancel_requested = 0`)
      .run(fingerprint, draft.sessionId, draft.markdown, draft.maxTokens, id, owner);
    if (!saved.changes) throw new Error("任务已取消或租约已失效，无法保存续写草稿");
  }

  deleteFinishedJob(id: string): boolean {
    return this.db.prepare("DELETE FROM jobs WHERE id = ? AND status IN ('done', 'failed', 'cancelled')").run(id).changes === 1;
  }

  listJobs(limit = 100): Job[] {
    return this.db
      .prepare("SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?")
      .all(limit)
      .map((r) => jobRow(r as Row));
  }

  listActiveJobs(): Job[] {
    return this.db
      .prepare("SELECT * FROM jobs WHERE status IN ('queued', 'running') ORDER BY created_at DESC")
      .all()
      .map((r) => jobRow(r as Row));
  }

  keepResearch(id: string) {
    return !!this.db.prepare(`SELECT 1 FROM jobs WHERE id = ? AND
      (status IN ('queued', 'running') OR EXISTS (SELECT 1 FROM article_drafts WHERE job_id = jobs.id))`).get(id);
  }

  activeJobIds(): Set<string> {
    return new Set(
      this.db
        .prepare("SELECT id FROM jobs WHERE status IN ('queued', 'running')")
        .all()
        .map((r) => String((r as Row).id)),
    );
  }

  appendLog(jobId: string, level: JobLog["level"], message: string): void {
    this.db
      .prepare("INSERT INTO job_logs (job_id, level, message, created_at) VALUES (?, ?, ?, ?)")
      .run(jobId, level, message.slice(0, 8000), now());
  }

  listLogs(jobId: string): JobLog[] {
    return this.db
      .prepare("SELECT * FROM job_logs WHERE job_id = ? ORDER BY id ASC")
      .all(jobId)
      .map((r) => logRow(r as Row));
  }

  claimNext(owner: string, leaseMs = 60_000): Job | null {
    const ts = new Date();
    const leaseEnd = new Date(ts.getTime() + leaseMs).toISOString();
    const row = this.db
      .prepare(
        `UPDATE jobs
         SET status = 'running', lease_owner = ?, lease_expires_at = ?, attempts = attempts + 1,
             started_at = COALESCE(started_at, ?), error = NULL
         WHERE id = (
           SELECT id FROM jobs
           WHERE status = 'queued' AND run_after <= ?
           ORDER BY priority DESC, created_at ASC
           LIMIT 1
         ) AND status = 'queued'
         RETURNING *`,
      )
      .get(owner, leaseEnd, ts.toISOString(), ts.toISOString()) as Row | undefined;
    return row ? jobRow(row) : null;
  }

  startAttempt(id: string, owner: string, hard: number, idle?: number) {
    const start = now();
    return this.db.prepare(`UPDATE jobs SET attempt_started_at = ?, last_activity_at = ?, timeout_sec = ?, idle_timeout_sec = ?
      WHERE id = ? AND lease_owner = ? AND status = 'running'`).run(start, start, hard, idle ?? null, id, owner).changes === 1;
  }

  heartbeat(jobId: string, owner: string, activityAt?: string, leaseMs = 60_000): Job | null {
    const leaseEnd = new Date(Date.now() + leaseMs).toISOString();
    const result = this.db
      .prepare("UPDATE jobs SET lease_expires_at = ?, last_activity_at = COALESCE(?, last_activity_at) WHERE id = ? AND lease_owner = ? AND status = 'running'")
      .run(leaseEnd, activityAt ?? null, jobId, owner);
    if (Number(result.changes) === 0) return null;
    return this.getJob(jobId);
  }

  completeJob(jobId: string, owner: string, result: unknown): boolean {
    return Number(
      this.db
        .prepare(
          `UPDATE jobs SET status = 'done', result_json = ?, error = NULL, lease_owner = NULL, lease_expires_at = NULL, finished_at = ?
           WHERE id = ? AND lease_owner = ? AND status = 'running' AND cancel_requested = 0`,
        )
        .run(JSON.stringify(result), now(), jobId, owner).changes,
    ) > 0;
  }

  finishFailed(jobId: string, owner: string, error: string): boolean {
    return Number(
      this.db
        .prepare(
          `UPDATE jobs SET status = 'failed', error = ?, lease_owner = NULL, lease_expires_at = NULL, finished_at = ?
           WHERE id = ? AND lease_owner = ? AND status = 'running'`,
        )
        .run(error.slice(0, 8000), now(), jobId, owner).changes,
    ) > 0;
  }

  finishCancelled(jobId: string, owner: string): boolean {
    return Number(
      this.db
        .prepare(
          `UPDATE jobs SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL, finished_at = ?
           WHERE id = ? AND lease_owner = ? AND status = 'running'`,
        )
        .run(now(), jobId, owner).changes,
    ) > 0;
  }

  applyProviderLimit(job: Job, origin: string, rejection?: { retryAfterMs: number | null; publishStarted?: boolean }): Job | null {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const time = Date.now();
      if (rejection) {
        this.db.prepare(recordLimit!).run(origin, time, rejection.retryAfterMs, job.id, job.leaseOwner);
      }
      const deferred = this.db.prepare(deferJob!).get(
        origin, time, Number(!!rejection), Number(!!rejection?.publishStarted), job.id, job.leaseOwner,
      );
      if (!deferred && !rejection) this.db.prepare(reserveSlot!).run(time, origin, time, time);
      this.db.exec("COMMIT");
      return deferred ? jobRow(deferred) : null;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  scheduleRetry(job: Job, error: string): void {
    const ownerClause = job.leaseOwner ? " AND lease_owner = ?" : "";
    const ownerArgs = job.leaseOwner ? [job.leaseOwner] : [];
    if (job.attempts >= job.maxAttempts) {
      this.db
        .prepare(
          `UPDATE jobs SET status = 'failed', error = ?, lease_owner = NULL, lease_expires_at = NULL, finished_at = ?
           WHERE id = ? AND status = 'running'${ownerClause}`,
        )
        .run(error.slice(0, 8000), now(), job.id, ...ownerArgs);
      return;
    }
    const runAfter = new Date(Date.now() + backoffMs(job.attempts)).toISOString();
    this.db
      .prepare(
        `UPDATE jobs SET status = 'queued', run_after = ?, error = ?, lease_owner = NULL, lease_expires_at = NULL
         WHERE id = ? AND status = 'running'${ownerClause}`,
      )
      .run(runAfter, error.slice(0, 8000), job.id, ...ownerArgs);
  }

  cancelJob(id: string): Job | null {
    const job = this.getJob(id);
    if (!job) return null;
    if (job.status === "queued") {
      this.db
        .prepare("UPDATE jobs SET status = 'cancelled', finished_at = ? WHERE id = ? AND status = 'queued'")
        .run(now(), id);
    } else if (job.status === "running") {
      this.db.prepare("UPDATE jobs SET cancel_requested = 1 WHERE id = ? AND status = 'running'").run(id);
    }
    return this.getJob(id);
  }

  retryJob(id: string, patch: { profileId?: string; payloadJson?: string } = {}): Job | null {
    const job = this.getJob(id);
    if (!job || (job.status !== "failed" && job.status !== "cancelled")) return job;
    this.db
      .prepare(
        `UPDATE jobs SET status = 'queued', attempts = 0, rate_limit_retries = 0, rate_limit_wait_ms = 0, run_after = ?, lease_owner = NULL, lease_expires_at = NULL,
         cancel_requested = 0, error = NULL, result_json = NULL, started_at = NULL, finished_at = NULL,
         profile_id = ?, payload_json = ? WHERE id = ?`,
      )
      .run(now(), patch.profileId ?? job.profileId, patch.payloadJson ?? job.payloadJson, id);
    return this.getJob(id);
  }

  moveJob(id: string, direction: "up" | "down"): Job | null {
    const delta = direction === "up" ? 1 : -1;
    this.db.prepare("UPDATE jobs SET priority = priority + ? WHERE id = ? AND status = 'queued'").run(delta, id);
    return this.getJob(id);
  }

  recoverStaleJobs(
    referenceTime = Date.now(),
    onRecovered?: (job: Job, recovered: Job | null) => void,
    excludeJobIds: ReadonlySet<string> = new Set(),
  ): number {
    const stale = this.db
      .prepare("SELECT * FROM jobs WHERE status = 'running' AND lease_expires_at < ?")
      .all(new Date(referenceTime).toISOString())
      .map((r) => jobRow(r as Row))
      .filter((job) => !excludeJobIds.has(job.id));
    for (const job of stale) {
      const message = `Worker 租约过期，任务被自动回收（第 ${job.attempts} 次尝试）`;
      if (job.cancelRequested) {
        this.db
          .prepare("UPDATE jobs SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL, finished_at = ? WHERE id = ?")
          .run(now(), job.id);
      } else {
        this.scheduleRetry(job, message);
      }
      this.appendLog(job.id, "warn", message);
      onRecovered?.(job, this.getJob(job.id));
    }
    return stale.length;
  }
}
