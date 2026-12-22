use crate::domain::{DomainResult, Job, JobLog, JobStatus};
use crate::store::db::{lock_db, now_iso, SharedDb};
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::HashSet;
use uuid::Uuid;

fn parse_job_status(value: String) -> JobStatus {
    serde_json::from_value(serde_json::Value::String(value)).unwrap_or(JobStatus::Failed)
}

fn job_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Job> {
    Ok(Job {
        id: row.get("id")?,
        job_type: row.get("type")?,
        idempotency_key: row.get("idempotency_key")?,
        profile_id: row.get("profile_id")?,
        payload_json: row.get("payload_json")?,
        result_json: row.get("result_json")?,
        status: parse_job_status(row.get::<_, String>("status")?),
        priority: row.get("priority")?,
        attempts: row.get("attempts")?,
        max_attempts: row.get("max_attempts")?,
        rate_limit_retries: row.get("rate_limit_retries")?,
        rate_limit_wait_ms: row.get("rate_limit_wait_ms")?,
        attempt_started_at: row.get("attempt_started_at")?,
        last_activity_at: row.get("last_activity_at")?,
        timeout_sec: row.get("timeout_sec")?,
        idle_timeout_sec: row.get("idle_timeout_sec")?,
        run_after: row.get("run_after")?,
        lease_owner: row.get("lease_owner")?,
        lease_expires_at: row.get("lease_expires_at")?,
        cancel_requested: row.get::<_, i64>("cancel_requested")? != 0,
        error: row.get("error")?,
        created_at: row.get("created_at")?,
        started_at: row.get("started_at")?,
        finished_at: row.get("finished_at")?,
    })
}

fn log_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<JobLog> {
    Ok(JobLog {
        id: row.get("id")?,
        job_id: row.get("job_id")?,
        level: row.get("level")?,
        message: row.get("message")?,
        created_at: row.get("created_at")?,
    })
}

pub fn backoff_ms(attempts: i64) -> i64 {
    [30_000, 120_000, 600_000][(attempts.clamp(1, 3) - 1) as usize]
}

fn iso_after(ms: i64) -> String {
    (chrono::Utc::now() + chrono::Duration::milliseconds(ms))
        .format("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string()
}

fn iso_at_epoch(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .unwrap_or_else(chrono::Utc::now)
        .format("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string()
}

fn get_job_conn(conn: &Connection, id: &str) -> DomainResult<Option<Job>> {
    Ok(conn
        .query_row("SELECT * FROM jobs WHERE id = ?", [id], job_from_row)
        .optional()?)
}

pub(crate) fn find_active_by_idempotency_conn(conn: &Connection, key: &str) -> DomainResult<Option<Job>> {
    Ok(conn.query_row("SELECT * FROM jobs WHERE idempotency_key = ? AND status IN ('queued', 'running') LIMIT 1", [key], job_from_row).optional()?)
}

pub(crate) fn list_active_jobs_conn(conn: &Connection) -> DomainResult<Vec<Job>> {
    let mut stmt = conn.prepare("SELECT * FROM jobs WHERE status IN ('queued', 'running') ORDER BY created_at DESC")?;
    let rows = stmt
        .query_map([], job_from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    drop(stmt);
    Ok(rows)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn enqueue_job_conn(
    conn: &Connection,
    job_type: &str,
    payload: &serde_json::Value,
    profile_id: &str,
    idempotency_key: Option<&str>,
    priority: Option<i64>,
    max_attempts: Option<i64>,
    run_after: Option<&str>,
) -> DomainResult<(Job, bool)> {
    if let Some(key) = idempotency_key {
        if let Some(job) = find_active_by_idempotency_conn(conn, key)? {
            return Ok((job, true));
        }
    }
    let id = Uuid::new_v4().to_string();
    let ts = now_iso();
    let insert = conn.execute(
        "INSERT INTO jobs (id, type, idempotency_key, profile_id, payload_json, status, priority, max_attempts, run_after, created_at) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)",
        params![id, job_type, idempotency_key, profile_id, serde_json::to_string(payload)?, priority.unwrap_or(0), max_attempts.unwrap_or(3), run_after.unwrap_or(&ts), ts],
    );
    match insert {
        Ok(_) => Ok((get_job_conn(conn, &id)?.expect("inserted job"), false)),
        Err(error)
            if idempotency_key.is_some()
                && error.to_string().to_ascii_lowercase().contains("unique") =>
        {
            let key = idempotency_key.expect("checked");
            if let Some(job) = find_active_by_idempotency_conn(conn, key)? {
                Ok((job, true))
            } else {
                Err(error.into())
            }
        }
        Err(error) => Err(error.into()),
    }
}

#[derive(Clone)]
pub struct ArticleDraft {
    pub repair_source: Option<String>,
    pub session_id: String,
    pub markdown: String,
    pub max_tokens: u32,
}

#[derive(Clone)]
pub struct QueueStore {
    pub db: SharedDb,
}

impl QueueStore {
    pub fn new(db: SharedDb) -> Self {
        Self { db }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn enqueue_job(
        &self,
        job_type: &str,
        payload: &serde_json::Value,
        profile_id: &str,
        idempotency_key: Option<&str>,
        priority: Option<i64>,
        max_attempts: Option<i64>,
        run_after: Option<&str>,
    ) -> DomainResult<(Job, bool)> {
        let conn = lock_db(&self.db)?;
        enqueue_job_conn(
            &conn,
            job_type,
            payload,
            profile_id,
            idempotency_key,
            priority,
            max_attempts,
            run_after,
        )
    }

    pub fn find_active_by_idempotency(&self, key: &str) -> DomainResult<Option<Job>> {
        let conn = lock_db(&self.db)?;
        find_active_by_idempotency_conn(&conn, key)
    }

    pub fn get_job(&self, id: &str) -> DomainResult<Option<Job>> {
        let conn = lock_db(&self.db)?;
        get_job_conn(&conn, id)
    }

    pub fn article_draft(&self, id: &str, fingerprint: &str) -> DomainResult<Option<ArticleDraft>> {
        let conn = lock_db(&self.db)?;
        Ok(conn.query_row(
            "SELECT session_id, markdown, max_tokens, repair_source FROM article_drafts WHERE job_id = ? AND fingerprint = ?",
            params![id, fingerprint],
            |row| Ok(ArticleDraft { session_id: row.get(0)?, markdown: row.get(1)?, max_tokens: row.get(2)?, repair_source: row.get(3)? }),
        ).optional()?)
    }

    pub fn save_repair_source(&self, id: &str, owner: &str, fingerprint: &str, source: &str) -> DomainResult<()> {
        lock_db(&self.db)?.execute(
            "INSERT INTO article_drafts (job_id, fingerprint, session_id, markdown, max_tokens, repair_source)
             SELECT id, ?, '', '', 0, ? FROM jobs
             WHERE id = ? AND lease_owner = ? AND status = 'running' AND cancel_requested = 0
             ON CONFLICT(job_id) DO UPDATE SET fingerprint = excluded.fingerprint, repair_source = excluded.repair_source",
            params![fingerprint, source, id, owner],
        )?;
        Ok(())
    }

    pub fn clear_repair_source(&self, id: &str, owner: &str) -> DomainResult<()> {
        lock_db(&self.db)?.execute(
            "UPDATE article_drafts SET repair_source = NULL WHERE job_id = ? AND EXISTS
             (SELECT 1 FROM jobs WHERE id = job_id AND lease_owner = ? AND status = 'running')",
            params![id, owner],
        )?;
        Ok(())
    }

    pub fn save_article_draft(
        &self,
        id: &str,
        owner: &str,
        fingerprint: &str,
        draft: &ArticleDraft,
    ) -> DomainResult<bool> {
        let conn = lock_db(&self.db)?;
        Ok(conn.execute(
            "INSERT OR REPLACE INTO article_drafts (job_id, fingerprint, session_id, markdown, max_tokens)
             SELECT id, ?, ?, ?, ? FROM jobs WHERE id = ? AND lease_owner = ? AND status = 'running' AND cancel_requested = 0",
            params![fingerprint, draft.session_id, draft.markdown, draft.max_tokens, id, owner],
        )? == 1)
    }

    pub fn delete_finished_job(&self, id: &str) -> DomainResult<bool> {
        let conn = lock_db(&self.db)?;
        Ok(conn.execute(
            "DELETE FROM jobs WHERE id = ? AND status IN ('done', 'failed', 'cancelled')",
            [id],
        )? == 1)
    }

    pub fn list_active_jobs(&self) -> DomainResult<Vec<Job>> {
        let conn = lock_db(&self.db)?;
        list_active_jobs_conn(&conn)
    }

    pub fn list_jobs(&self, limit: Option<usize>) -> DomainResult<Vec<Job>> {
        let conn = lock_db(&self.db)?;
        let mut stmt = conn.prepare("SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?")?;
        let rows = stmt
            .query_map([limit.unwrap_or(100) as i64], job_from_row)?
            .collect::<Result<Vec<_>, _>>()?;
        drop(stmt);
        Ok(rows)
    }

    pub fn keep_research(&self, id: &str) -> DomainResult<bool> {
        Ok(lock_db(&self.db)?.prepare(
            "SELECT 1 FROM jobs WHERE id = ? AND
             (status IN ('queued', 'running') OR EXISTS (SELECT 1 FROM article_drafts WHERE job_id = jobs.id))"
        )?.exists([id])?)
    }

    pub fn active_job_ids(&self) -> DomainResult<HashSet<String>> {
        let conn = lock_db(&self.db)?;
        let mut stmt = conn.prepare("SELECT id FROM jobs WHERE status IN ('queued', 'running')")?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<Result<HashSet<_>, _>>()?;
        drop(stmt);
        Ok(rows)
    }

    pub fn list_logs(&self, job_id: &str) -> DomainResult<Vec<JobLog>> {
        let conn = lock_db(&self.db)?;
        let mut stmt = conn.prepare("SELECT * FROM job_logs WHERE job_id = ? ORDER BY id ASC")?;
        let rows = stmt
            .query_map([job_id], log_from_row)?
            .collect::<Result<Vec<_>, _>>()?;
        drop(stmt);
        Ok(rows)
    }

    pub fn append_log(&self, job_id: &str, level: &str, message: &str) -> DomainResult<()> {
        let truncated: String = message.chars().take(8000).collect();
        lock_db(&self.db)?.execute(
            "INSERT INTO job_logs (job_id, level, message, created_at) VALUES (?, ?, ?, ?)",
            params![job_id, level, truncated, now_iso()],
        )?;
        Ok(())
    }

    pub fn claim_next(&self, owner: &str, lease_ms: Option<i64>) -> DomainResult<Option<Job>> {
        let ts = now_iso();
        let lease_end = iso_after(lease_ms.unwrap_or(60_000));
        let conn = lock_db(&self.db)?;
        Ok(conn.query_row(
            "UPDATE jobs SET status = 'running', lease_owner = ?, lease_expires_at = ?, attempts = attempts + 1, started_at = COALESCE(started_at, ?), error = NULL WHERE id = (SELECT id FROM jobs WHERE status = 'queued' AND run_after <= ? ORDER BY priority DESC, created_at ASC LIMIT 1) AND status = 'queued' RETURNING *",
            params![owner, lease_end, ts, ts], job_from_row).optional()?)
    }

    pub fn claim_job(
        &self,
        job_id: &str,
        owner: &str,
        lease_ms: Option<i64>,
    ) -> DomainResult<Option<Job>> {
        let ts = now_iso();
        let lease_end = iso_after(lease_ms.unwrap_or(60_000));
        let conn = lock_db(&self.db)?;
        Ok(conn.query_row(
            "UPDATE jobs SET status = 'running', lease_owner = ?, lease_expires_at = ?, attempts = attempts + 1, started_at = COALESCE(started_at, ?), error = NULL WHERE id = ? AND status = 'queued' AND run_after <= ? RETURNING *",
            params![owner, lease_end, ts, job_id, ts], job_from_row).optional()?)
    }

    pub fn start_attempt(&self, id: &str, owner: &str, hard: u64, idle: Option<u64>) -> DomainResult<bool> {
        let start = now_iso();
        Ok(lock_db(&self.db)?.execute(
            "UPDATE jobs SET attempt_started_at = ?, last_activity_at = ?, timeout_sec = ?, idle_timeout_sec = ?
             WHERE id = ? AND lease_owner = ? AND status = 'running'",
            params![start, start, hard as i64, idle.map(|s| s as i64), id, owner],
        )? == 1)
    }

    pub fn heartbeat(
        &self,
        job_id: &str,
        owner: &str,
        activity_at: Option<&str>,
        lease_ms: Option<i64>,
    ) -> DomainResult<Option<Job>> {
        let lease_end = iso_after(lease_ms.unwrap_or(60_000));
        let changed = lock_db(&self.db)?.execute(
            "UPDATE jobs SET lease_expires_at = ?, last_activity_at = COALESCE(?, last_activity_at) WHERE id = ? AND lease_owner = ? AND status = 'running'",
            params![lease_end, activity_at, job_id, owner],
        )?;
        if changed == 0 {
            Ok(None)
        } else {
            self.get_job(job_id)
        }
    }

    pub fn is_cancel_requested(&self, job_id: &str) -> DomainResult<bool> {
        let conn = lock_db(&self.db)?;
        Ok(conn
            .query_row(
                "SELECT cancel_requested FROM jobs WHERE id = ?",
                [job_id],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
            .unwrap_or(0)
            != 0)
    }

    pub fn complete_job(
        &self,
        job_id: &str,
        owner: &str,
        result: &serde_json::Value,
    ) -> DomainResult<bool> {
        let conn = lock_db(&self.db)?;
        Ok(conn.execute(
            "UPDATE jobs SET status = 'done', result_json = ?, error = NULL, lease_owner = NULL, lease_expires_at = NULL, finished_at = ? WHERE id = ? AND lease_owner = ? AND status = 'running' AND cancel_requested = 0",
            params![serde_json::to_string(result)?, now_iso(), job_id, owner])? > 0)
    }

    pub fn finish_failed(&self, job_id: &str, owner: &str, error: &str) -> DomainResult<bool> {
        let error: String = error.chars().take(8000).collect();
        let conn = lock_db(&self.db)?;
        Ok(conn.execute(
            "UPDATE jobs SET status = 'failed', error = ?, lease_owner = NULL, lease_expires_at = NULL, finished_at = ? WHERE id = ? AND lease_owner = ? AND status = 'running'",
            params![error, now_iso(), job_id, owner])? > 0)
    }

    pub fn finish_cancelled(&self, job_id: &str, owner: &str) -> DomainResult<bool> {
        let conn = lock_db(&self.db)?;
        Ok(conn.execute(
            "UPDATE jobs SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL, finished_at = ? WHERE id = ? AND lease_owner = ? AND status = 'running'",
            params![now_iso(), job_id, owner])? > 0)
    }

    pub fn apply_provider_limit(
        &self,
        job: &Job,
        origin: &str,
        rejection: Option<crate::harness::RateLimit>,
    ) -> DomainResult<Option<Job>> {
        let mut statements = include_str!("../../../src/lib/db/rate-limit.sql").split(';');
        let record = statements.next().unwrap();
        let defer = statements.next().unwrap();
        let reserve = statements.next().unwrap();
        let mut conn = lock_db(&self.db)?;
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let now = chrono::Utc::now().timestamp_millis();
        if let Some(limit) = rejection {
            tx.execute(
                record,
                params![origin, now, limit.retry_after_ms, job.id, job.lease_owner],
            )?;
        }
        let deferred = tx
            .query_row(
                defer,
                params![
                    origin,
                    now,
                    rejection.is_some(),
                    rejection.is_some_and(|r| r.publish_started),
                    job.id,
                    job.lease_owner
                ],
                job_from_row,
            )
            .optional()?;
        if deferred.is_none() && rejection.is_none() {
            tx.execute(reserve, params![now, origin, now, now])?;
        }
        tx.commit()?;
        Ok(deferred)
    }

    pub fn schedule_retry(&self, job: &Job, error: &str) -> DomainResult<()> {
        let error: String = error.chars().take(8000).collect();
        let conn = lock_db(&self.db)?;
        if job.attempts >= job.max_attempts {
            if let Some(owner) = &job.lease_owner {
                conn.execute("UPDATE jobs SET status = 'failed', error = ?, lease_owner = NULL, lease_expires_at = NULL, finished_at = ? WHERE id = ? AND status = 'running' AND lease_owner = ?", params![error, now_iso(), job.id, owner])?;
            } else {
                conn.execute("UPDATE jobs SET status = 'failed', error = ?, lease_owner = NULL, lease_expires_at = NULL, finished_at = ? WHERE id = ? AND status = 'running'", params![error, now_iso(), job.id])?;
            }
        } else {
            let run_after = iso_after(backoff_ms(job.attempts));
            if let Some(owner) = &job.lease_owner {
                conn.execute("UPDATE jobs SET status = 'queued', run_after = ?, error = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ? AND status = 'running' AND lease_owner = ?", params![run_after, error, job.id, owner])?;
            } else {
                conn.execute("UPDATE jobs SET status = 'queued', run_after = ?, error = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ? AND status = 'running'", params![run_after, error, job.id])?;
            }
        }
        Ok(())
    }

    pub fn fail_or_retry_job(
        &self,
        job_id: &str,
        owner: &str,
        error: &str,
        retryable: bool,
    ) -> DomainResult<()> {
        if let Some(mut job) = self.get_job(job_id)? {
            job.lease_owner = Some(owner.to_string());
            if retryable {
                self.schedule_retry(&job, error)
            } else {
                self.finish_failed(job_id, owner, error).map(|_| ())
            }
        } else {
            Ok(())
        }
    }

    pub fn cancel_job(&self, id: &str) -> DomainResult<Option<Job>> {
        let Some(job) = self.get_job(id)? else {
            return Ok(None);
        };
        {
            let conn = lock_db(&self.db)?;
            if job.status == JobStatus::Queued {
                conn.execute("UPDATE jobs SET status = 'cancelled', finished_at = ? WHERE id = ? AND status = 'queued'", params![now_iso(), id])?;
            } else if job.status == JobStatus::Running {
                conn.execute(
                    "UPDATE jobs SET cancel_requested = 1 WHERE id = ? AND status = 'running'",
                    [id],
                )?;
            }
        }
        self.get_job(id)
    }

    pub fn retry_job(
        &self,
        id: &str,
        profile_id: Option<&str>,
        payload_json: Option<&str>,
    ) -> DomainResult<Option<Job>> {
        let Some(job) = self.get_job(id)? else {
            return Ok(None);
        };
        if !matches!(job.status, JobStatus::Failed | JobStatus::Cancelled) {
            return Ok(Some(job));
        }
        lock_db(&self.db)?.execute(
            "UPDATE jobs SET status = 'queued', attempts = 0, rate_limit_retries = 0, rate_limit_wait_ms = 0, run_after = ?, lease_owner = NULL, lease_expires_at = NULL, cancel_requested = 0, error = NULL, result_json = NULL, started_at = NULL, finished_at = NULL, profile_id = ?, payload_json = ? WHERE id = ?",
            params![now_iso(), profile_id.unwrap_or(&job.profile_id), payload_json.unwrap_or(&job.payload_json), id])?;
        self.get_job(id)
    }

    pub fn move_job(&self, id: &str, direction: &str) -> DomainResult<Option<Job>> {
        let delta = if direction == "up" { 1 } else { -1 };
        lock_db(&self.db)?.execute(
            "UPDATE jobs SET priority = priority + ? WHERE id = ? AND status = 'queued'",
            params![delta, id],
        )?;
        self.get_job(id)
    }

    pub fn recover_stale_jobs(
        &self,
        reference_time_ms: Option<i64>,
        exclude_job_ids: Option<&HashSet<String>>,
    ) -> DomainResult<Vec<Job>> {
        let reference = iso_at_epoch(
            reference_time_ms.unwrap_or_else(|| chrono::Utc::now().timestamp_millis()),
        );
        let jobs = {
            let conn = lock_db(&self.db)?;
            let mut stmt = conn
                .prepare("SELECT * FROM jobs WHERE status = 'running' AND lease_expires_at < ?")?;
            let mut rows = stmt
                .query_map([reference], job_from_row)?
                .collect::<Result<Vec<_>, _>>()?;
            drop(stmt);
            rows.retain(|job| exclude_job_ids.is_none_or(|ids| !ids.contains(&job.id)));
            rows
        };
        let mut recovered = Vec::with_capacity(jobs.len());
        for job in &jobs {
            let message = format!(
                "Worker 租约过期，任务被自动回收（第 {} 次尝试）",
                job.attempts
            );
            if job.cancel_requested {
                lock_db(&self.db)?.execute("UPDATE jobs SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL, finished_at = ? WHERE id = ?", params![now_iso(), job.id])?;
            } else {
                self.schedule_retry(job, &message)?;
            }
            self.append_log(&job.id, "warn", &message)?;
            if let Some(job) = self.get_job(&job.id)? {
                recovered.push(job);
            }
        }
        Ok(recovered)
    }

    pub fn has_active_job_for_slug(&self, slug: &str) -> DomainResult<bool> {
        crate::content::delete::active_job_targets_slug(&self.db, slug)
    }

    pub fn find_active_rewrite_job(&self, slug: &str) -> DomainResult<Option<Job>> {
        let conn = lock_db(&self.db)?;
        let mut stmt = conn.prepare("SELECT * FROM jobs WHERE status IN ('queued', 'running')")?;
        let jobs = stmt
            .query_map([], job_from_row)?
            .collect::<Result<Vec<_>, _>>()?;
        drop(stmt);
        Ok(jobs.into_iter().find(|job| {
            serde_json::from_str::<serde_json::Value>(&job.payload_json)
                .ok()
                .is_some_and(|p| {
                    job.job_type.contains("rewrite")
                        && (p.get("slug").and_then(|v| v.as_str()) == Some(slug)
                            || p.get("articleSlug").and_then(|v| v.as_str()) == Some(slug))
                })
        }))
    }
}
