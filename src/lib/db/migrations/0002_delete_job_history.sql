-- Synced results can restore completed jobs on startup. Keep only their deleted IDs locally.
CREATE TABLE deleted_result_jobs (id TEXT PRIMARY KEY);

CREATE TRIGGER detach_deleted_job AFTER DELETE ON jobs
BEGIN
  UPDATE topics SET latest_job_id = NULL WHERE latest_job_id = OLD.id;
  UPDATE note_replies SET job_id = NULL WHERE job_id = OLD.id;
  INSERT OR IGNORE INTO deleted_result_jobs (id)
    SELECT OLD.id WHERE OLD.type = 'generate_article' AND OLD.status = 'done';
END;
