CREATE TABLE stars (
  slug        TEXT PRIMARY KEY,
  starred_at  TEXT NOT NULL
);

CREATE TABLE notes (
  id           TEXT PRIMARY KEY,
  slug         TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('note', 'question')),
  status       TEXT NOT NULL CHECK (status IN ('open', 'queued', 'answered', 'resolved')),
  block_id     TEXT,
  quote_exact  TEXT,
  quote_prefix TEXT,
  quote_suffix TEXT,
  body         TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX notes_slug_idx ON notes(slug, status, created_at);

CREATE TABLE note_replies (
  id           TEXT PRIMARY KEY,
  note_id      TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  author       TEXT NOT NULL CHECK (author IN ('user', 'assistant')),
  body         TEXT NOT NULL,
  sources_json TEXT,
  job_id       TEXT,
  created_at   TEXT NOT NULL
);
CREATE INDEX note_replies_note_idx ON note_replies(note_id, created_at);

CREATE TABLE topics (
  id                    TEXT PRIMARY KEY,
  title                 TEXT NOT NULL,
  prompt                TEXT NOT NULL,
  repos_json            TEXT,
  profile_id            TEXT NOT NULL,
  status                TEXT NOT NULL CHECK (status IN ('backlog', 'queued', 'running', 'done', 'failed')),
  suggested_topics_json TEXT,
  suggested_tags_json   TEXT,
  result_slug           TEXT,
  latest_job_id         TEXT,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL
);
CREATE INDEX topics_status_idx ON topics(status, updated_at);

CREATE TABLE jobs (
  id               TEXT PRIMARY KEY,
  type             TEXT NOT NULL,
  idempotency_key  TEXT,
  profile_id       TEXT NOT NULL,
  payload_json     TEXT NOT NULL,
  result_json      TEXT,
  status           TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled')),
  priority         INTEGER NOT NULL DEFAULT 0,
  attempts         INTEGER NOT NULL DEFAULT 0,
  max_attempts     INTEGER NOT NULL DEFAULT 3,
  run_after        TEXT NOT NULL,
  lease_owner      TEXT,
  lease_expires_at TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  error            TEXT,
  created_at       TEXT NOT NULL,
  started_at       TEXT,
  finished_at      TEXT
);
CREATE INDEX jobs_claim_idx ON jobs(status, run_after, priority, created_at);
CREATE INDEX jobs_lease_idx ON jobs(status, lease_expires_at);
CREATE UNIQUE INDEX jobs_active_idempotency_idx ON jobs(idempotency_key)
  WHERE idempotency_key IS NOT NULL AND status IN ('queued', 'running');

CREATE TABLE job_logs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id     TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  level      TEXT NOT NULL,
  message    TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX job_logs_job_idx ON job_logs(job_id, id);

CREATE VIRTUAL TABLE search_fts USING fts5(
  entity_type,
  entity_id,
  title,
  body,
  tags,
  tokenize = 'unicode61'
);
