ALTER TABLE jobs ADD COLUMN attempt_started_at TEXT;
ALTER TABLE jobs ADD COLUMN last_activity_at TEXT;
ALTER TABLE jobs ADD COLUMN timeout_sec INTEGER;
ALTER TABLE jobs ADD COLUMN idle_timeout_sec INTEGER;
ALTER TABLE article_drafts ADD COLUMN repair_source TEXT;

CREATE TRIGGER clear_attempt_clock AFTER UPDATE OF status ON jobs
WHEN NEW.status = 'queued' AND OLD.status <> 'queued'
BEGIN
  UPDATE jobs SET attempt_started_at = NULL, last_activity_at = NULL,
    timeout_sec = NULL, idle_timeout_sec = NULL WHERE id = NEW.id;
END;
