-- Restore history only. Never enqueue a pulled result or replace local records.
WITH result AS (SELECT ? AS data, ? AS slug)
INSERT OR IGNORE INTO jobs
  (id, type, profile_id, payload_json, result_json, status, run_after, created_at, started_at, finished_at)
SELECT data->>'jobId', 'generate_article', data->>'profileId',
       json_object('topicId', data->>'topicId', 'title', data->>'title'),
       json_object('slug', slug, 'title', data->>'title'), 'done',
       data->>'createdAt', data->>'createdAt', data->>'startedAt', data->>'finishedAt'
FROM result WHERE CASE WHEN json_valid(data) THEN
  data->>'slug' = slug AND length(data->>'jobId') = 36 AND length(data->>'topicId') = 36
  AND NOT EXISTS (SELECT 1 FROM deleted_result_jobs WHERE id = data->>'jobId')
  AND data->>'finishedAt' IS NOT NULL AND data->>'title' IS NOT NULL END;

WITH result AS (SELECT ? AS data, ? AS slug)
INSERT OR IGNORE INTO topics
  (id, title, prompt, profile_id, status, result_slug, latest_job_id, created_at, updated_at)
SELECT data->>'topicId', data->>'title', '', data->>'profileId', 'done',
       slug, data->>'jobId', data->>'topicCreatedAt', data->>'finishedAt'
FROM result WHERE CASE WHEN json_valid(data) THEN data->>'slug' = slug AND EXISTS (
  SELECT 1 FROM jobs WHERE id = data->>'jobId' AND type = 'generate_article'
    AND status = 'done' AND result_json->>'slug' = slug AND payload_json->>'topicId' = data->>'topicId'
) END;
