ALTER TABLE jobs ADD COLUMN rate_limit_retries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN rate_limit_wait_ms INTEGER NOT NULL DEFAULT 0;

CREATE TABLE provider_cooldowns (
  origin TEXT PRIMARY KEY,
  next_ms INTEGER NOT NULL,
  ramp_until_ms INTEGER NOT NULL
);
