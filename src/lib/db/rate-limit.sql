-- Both workers execute these statements under BEGIN IMMEDIATE.
-- Only a provider rejection extends the cooldown. Never shorten a sibling's wait.
WITH input(origin, now_ms, hint_ms, job, owner) AS (VALUES (?, ?, ?, ?, ?)),
delay AS (
  SELECT origin, now_ms + coalesce(iif(hint_ms > 0, max(1000, hint_ms), NULL),
    min(600000, (30000 + abs(random() % 6001)) << min(rate_limit_retries, 5))
  ) AS until_ms
  FROM jobs, input
  WHERE id = job AND lease_owner = owner AND status = 'running' AND cancel_requested = 0
)
INSERT INTO provider_cooldowns (origin, next_ms, ramp_until_ms)
SELECT origin, until_ms, until_ms + 30000 FROM delay WHERE true
ON CONFLICT(origin) DO UPDATE SET
  next_ms = max(next_ms, excluded.next_ms),
  ramp_until_ms = max(ramp_until_ms, excluded.ramp_until_ms);

-- Refund the claim. Only actual 429s count as retries, all scheduled waits count toward 30 minutes.
WITH input(origin, now_ms, rejected, manual, job, owner) AS (VALUES (?, ?, ?, ?, ?, ?)),
decision AS MATERIALIZED (
  SELECT id, rejected, manual, now_ms, next_ms, next_ms - now_ms AS wait_ms,
    CASE WHEN cancel_requested THEN 'cancelled'
         WHEN manual THEN 'failed'
         WHEN rate_limit_wait_ms + next_ms - now_ms > 1800000 THEN 'failed'
         WHEN rejected AND rate_limit_retries >= 12 THEN 'failed'
         ELSE 'queued' END AS outcome
  FROM jobs, input LEFT JOIN provider_cooldowns USING (origin)
  WHERE id = job AND lease_owner = owner AND status = 'running'
    AND (cancel_requested OR next_ms > now_ms)
)
UPDATE jobs SET status = outcome, lease_owner = NULL, lease_expires_at = NULL,
  attempts = attempts - 1,
  rate_limit_retries = rate_limit_retries + (outcome = 'queued' AND rejected),
  rate_limit_wait_ms = rate_limit_wait_ms + iif(outcome = 'queued', wait_ms, 0),
  run_after = iif(outcome = 'queued', strftime('%Y-%m-%dT%H:%M:%fZ', next_ms / 1000.0, 'unixepoch'), run_after),
  finished_at = iif(outcome = 'queued', NULL, strftime('%Y-%m-%dT%H:%M:%fZ', now_ms / 1000.0, 'unixepoch')),
  error = CASE WHEN outcome = 'failed' AND manual THEN '模型服务限流（429），发布工具已运行，请先核对 Ku 文档再手动重试'
               WHEN outcome = 'failed' THEN '模型服务限流（429），已达到 12 次重试或 30 分钟等待上限' END
FROM decision WHERE jobs.id = decision.id RETURNING *;

-- Admit one job every five seconds for the first 30 seconds of recovery.
UPDATE provider_cooldowns SET next_ms = ? + 5000
WHERE origin = ? AND next_ms <= ? AND ramp_until_ms > ?;
