-- Keep partial Markdown private and out of published articles and job API responses.
CREATE TABLE article_drafts (
  job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
  fingerprint TEXT NOT NULL,
  session_id TEXT NOT NULL,
  markdown TEXT NOT NULL,
  max_tokens INTEGER NOT NULL
);

CREATE TRIGGER discard_article_draft AFTER UPDATE OF status, payload_json, profile_id ON jobs
WHEN NEW.status IN ('done', 'cancelled')
  OR NEW.payload_json <> OLD.payload_json OR NEW.profile_id <> OLD.profile_id
BEGIN
  DELETE FROM article_drafts WHERE job_id = NEW.id;
END;
