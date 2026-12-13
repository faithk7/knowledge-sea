CREATE TABLE article_publish_targets (
  slug TEXT NOT NULL,
  target TEXT NOT NULL,
  remote_id TEXT NOT NULL,
  remote_url TEXT,
  repo_id TEXT,
  parent_doc_id TEXT,
  last_job_id TEXT,
  last_payload_hash TEXT,
  last_verified_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (slug, target)
);

CREATE TABLE publish_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
