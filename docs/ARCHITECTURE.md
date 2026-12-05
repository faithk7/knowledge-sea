# Knowledge Sea — System Architecture

**Status:** Draft (v2 — Local-First Extensible Architecture)  
**Date:** 2026-12-05  
**Companion doc:** [PRD](./PRD.md)

---

## 1. Design Principles

1. **Local-first, zero external daemons**: Everything runs on Node.js + filesystem + SQLite (WAL mode). No Redis, Postgres, or Docker required.
2. **Markdown stays source of truth for content**: Generated and hand-written articles both live in `content/articles/<slug>/index.md` and pass the existing schema and safety pipeline (`src/lib/content/`).
3. **Strict isolation between UI, state, and long-running AI work**: Browser requests only read/write local state and enqueue jobs; an independent worker executes all DeepSeek harness / MCP runs.
4. **Thin, explicit extension seams**: Swapping the AI harness, adding an MCP server, or introducing a new background job type requires adding a config entry or one handler module — not refactoring core plumbing.

---

## 2. High-Level Topology

```text
┌────────────────────────────────────────────────────────────────────┐
│  Next.js App (Local Server Mode)                                   │
│  ├── Pages: Library / Search / Article Reader / Explore / Queue    │
│  └── Route Handlers (/api/articles, /api/stars, /api/notes,        │
│                      /api/topics, /api/jobs, /api/profiles)        │
└───────────────────────────────┬────────────────────────────────────┘
                                │ calls Repository Layer (src/lib/store/)
        ┌───────────────────────┴───────────────────────┐
        ▼                                               ▼
┌──────────────────────────────┐        ┌────────────────────────────────────┐
│ ArticleStore (Filesystem)    │        │ StateStore & QueueStore (SQLite)   │
│ content/articles/<slug>/     │        │ .data/knowledge-sea.db (WAL + FTS) │
│   ├── index.md               │        │   ├── stars                        │
│   └── assets/*               │        │   ├── notes & note_answers         │
│ content/taxonomy.yml         │        │   ├── topics                       │
│ (validated via schema.ts)    │        │   ├── jobs & job_logs              │
└──────────────────────────────┘        │   └── search_fts (derived index)   │
        ▲                               └──────────────────┬─────────────────┘
        │ atomic staged publish                            │ atomic job claim
        │                                                  │ + heartbeat lease
┌───────┴──────────────────────────────────────────────────┴─────────────────┐
│  Background Worker (scripts/worker.ts)                                     │
│  ├── Job Dispatcher  ──► Registry: { generate_article, answer_question }   │
│  ├── Context Builder ──► Article + Anchor + Repo/DeepWiki (token-budgeted) │
│  └── HarnessAdapter  ──► DeepSeekHarnessAdapter                            │
│                            └── Profile Loader (config/profiles.yml)        │
│                                  ├── Web Search provider                   │
│                                  └── DeepWiki MCP (+ future MCP servers)   │
└────────────────────────────────────────────────────────────────────────────┘
```

---

## 3. Runtime Modes (Local Server + Optional Static Export)

Current `next.config.mjs` hardcodes `output: "export"`, which disables Route Handlers.

- **Default (Local Workstation Mode)**: Standard Next.js server (`next dev` / `next start`) enabling `/api/*` Route Handlers, live filesystem reads (no restart needed when the worker writes a new article), and SQLite access.
- **Optional Static Export Mode** (if public static hosting is retained): Controlled via env flag (`STATIC_EXPORT=1`), exporting only `content/articles/` where `status: published` and `access: free`, excluding `/api/*` and `.data/`.

---

## 4. Storage Architecture

### 4.1 Content Store (`content/articles/`)
- Retains existing folder convention: `content/articles/<slug>/index.md` + relative `assets/`.
- Extends `frontMatterSchema` in `src/lib/content/schema.ts` with optional provenance fields (backward compatible with all existing articles):
  ```yaml
  source:
    origin: manual | generated
    profile: deep-research-default      # optional
    repos: ["https://github.com/..."]   # optional, used by Q&A context builder
    references: ["https://..."]         # optional citations
    generated_at: "2026-12-05T07:00:00Z"
  ```
- **Atomic Publish Pipeline**:
  1. Worker writes generated `index.md` and downloaded/generated assets into `.data/staging/<job-id>/`.
  2. Runs existing validation (`frontMatterSchema`, slug uniqueness/collision check, `renderMarkdown` sanitization, asset path safety).
  3. On pass: atomically moves staged directory into `content/articles/<slug>/`, copies referenced assets to `public/media/`, and updates `search_fts`.
  4. On fail: deletes or retains staging for inspection and marks job `failed` with exact validation errors — `content/articles/` is untouched.

### 4.2 Local State & Queue DB (`.data/knowledge-sea.db`)
- **Engine**: SQLite via Node's built-in `node:sqlite` (Node >= 22; workspace runs Node 26) or `better-sqlite3`, configured on open with:
  - `PRAGMA journal_mode = WAL;` (concurrent reads from Next.js + writes from Worker)
  - `PRAGMA busy_timeout = 5000;`
  - `PRAGMA foreign_keys = ON;`
- **Git hygiene**: Add `.data/` to `.gitignore` so personal notes, stars, and runtime job history never pollute git commits.
- **Migrations**: Versioned SQL files (`src/lib/db/migrations/0001_init.sql`, ...) tracked in `schema_migrations`, executed inside a transaction on startup.

#### Core Tables (Conceptual Schema)

```sql
-- 1. User stars
CREATE TABLE stars (
  slug        TEXT PRIMARY KEY,
  starred_at  TEXT NOT NULL
);

-- 2. Local notes & questions anchored to article content
CREATE TABLE notes (
  id           TEXT PRIMARY KEY,
  slug         TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('note', 'question')),
  status       TEXT NOT NULL CHECK (status IN ('open', 'queued', 'answered', 'resolved')),
  block_id     TEXT,              -- deterministic heading/paragraph hash
  quote_exact  TEXT,              -- W3C-style text quote anchor
  quote_prefix TEXT,
  quote_suffix TEXT,
  body         TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

-- 3. AI (or user follow-up) replies in a note thread
CREATE TABLE note_replies (
  id           TEXT PRIMARY KEY,
  note_id      TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  author       TEXT NOT NULL CHECK (author IN ('user', 'assistant')),
  body         TEXT NOT NULL,
  sources_json TEXT,              -- cited files / DeepWiki pages / URLs
  job_id       TEXT,
  created_at   TEXT NOT NULL
);

-- 4. Topic exploration backlog
CREATE TABLE topics (
  id              TEXT PRIMARY KEY,
  title           TEXT NOT NULL,
  prompt          TEXT NOT NULL,
  repos_json      TEXT,           -- target GitHub repos for DeepWiki MCP
  profile_id      TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('backlog', 'queued', 'running', 'done', 'failed')),
  result_slug     TEXT,
  latest_job_id   TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

-- 5. Generic crash-safe job queue
CREATE TABLE jobs (
  id               TEXT PRIMARY KEY,
  type             TEXT NOT NULL, -- 'generate_article' | 'answer_question' | ...
  idempotency_key  TEXT UNIQUE,
  profile_id       TEXT NOT NULL,
  payload_json     TEXT NOT NULL,
  result_json      TEXT,
  status           TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled')),
  priority         INTEGER NOT NULL DEFAULT 0,
  attempts         INTEGER NOT NULL DEFAULT 0,
  max_attempts     INTEGER NOT NULL DEFAULT 3,
  run_after        TEXT NOT NULL, -- supports backoff scheduling
  lease_owner      TEXT,
  lease_expires_at TEXT,
  error            TEXT,
  created_at       TEXT NOT NULL,
  started_at       TEXT,
  finished_at      TEXT
);

-- 6. Bounded execution logs for debugging failed/running jobs
CREATE TABLE job_logs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id     TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  level      TEXT NOT NULL,
  message    TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 7. Derived full-text search index (rebuildable from Markdown + notes)
CREATE VIRTUAL TABLE search_fts USING fts5(
  entity_type,  -- 'article' | 'note'
  entity_id,    -- slug or note_id
  title,
  body,
  tags,
  tokenize = 'unicode61'
);
```

---

## 5. Background Worker & Job Queue Robustness

### 5.1 Job Lifecycle State Machine

```text
           enqueue
              │
              ▼
          [queued] ◄─────────────── stale lease recovery / backoff retry
           │    │                       (attempts < max_attempts)
  cancel   │    │ atomic claim (lease_expires_at = now + 60s)
           │    ▼
           │ [running] ── heartbeat every 15s extends lease
           │   │  │  │
     cancel│   │  │  └──► error (attempts >= max_attempts) / schema fail
           ▼   │  │                     │
     [cancelled]  │                     ▼
                  │                 [failed] ──► manual retry ──► [queued]
                  ▼
               [done]
```

### 5.2 Robustness Mechanisms
- **Atomic Claim**: Worker claims at most `N` concurrent jobs (default `1` to respect API/MCP rate limits) using a single SQLite transaction (`UPDATE jobs SET status='running', lease_owner=?, lease_expires_at=?, attempts=attempts+1 WHERE id = (SELECT id FROM jobs WHERE status='queued' AND run_after <= ? ORDER BY priority DESC, created_at ASC LIMIT 1) RETURNING *`).
- **Stale Lease Sweeper**: Runs on worker startup and periodically (every 30s). Any `running` job whose `lease_expires_at < now` is returned to `queued` with exponential backoff (`30s`, `2m`, `10m`) or transitioned to `failed` if `attempts >= max_attempts`.
- **Per-Job Timeout & Process-Group Cleanup**: Each job runs under an `AbortController` with a profile-defined timeout (e.g., 10 min for deep article generation, 2 min for Q&A). Cancellation checks DB status during heartbeats and terminates spawned child process groups (`SIGTERM`, then `SIGKILL` after grace period).
- **Idempotency**: Submitting an identical `(type, normalized_target)` while a job is already `queued` or `running` returns the existing job instead of duplicating work.

---

## 6. Extensibility Seams

### 6.1 Pluggable `HarnessAdapter` Interface (`src/lib/harness/types.ts`)

```ts
export interface HarnessRequest {
  jobId: string;
  jobType: "generate_article" | "answer_question" | string;
  profile: HarnessProfile;
  systemPrompt: string;
  userPrompt: string;
  workingDir?: string;
  signal: AbortSignal;
  onLog: (level: "info" | "warn" | "error", msg: string) => void;
}

export interface HarnessResult {
  outputText: string;
  artifactsDir?: string;
  citations?: Array<{ label: string; url?: string; source: string }>;
  usage?: { inputTokens?: number; outputTokens?: number; durationMs: number };
}

export interface HarnessAdapter {
  readonly id: string;
  run(req: HarnessRequest): Promise<HarnessResult>;
}
```

- **Default implementation**: `DeepSeekHarnessAdapter` — invokes the local DeepSeek harness (CLI subprocess or SDK client) with the resolved profile's Web Search + DeepWiki MCP configuration.
- **Adding another backend**: Implement `HarnessAdapter` and register it by `id` in `src/lib/harness/registry.ts`.

### 6.2 Declarative Profiles (`config/profiles.yml`)

```yaml
profiles:
  deep-research-default:
    adapter: deepseek-harness
    model: deepseek-reasoner
    timeout_sec: 600
    tools:
      web_search:
        enabled: true
        provider: selected-default
      mcp_servers:
        - name: deepwiki
          enabled: true
    defaults:
      language: zh
      output_format: knowledge-sea-article-v1

  repo-qa-default:
    adapter: deepseek-harness
    model: deepseek-chat
    timeout_sec: 120
    context_budget_chars: 48000
    tools:
      web_search:
        enabled: false
      mcp_servers:
        - name: deepwiki
          enabled: true
```

- Validated via Zod on startup so misconfigured profiles fail fast with clear error messages.
- Secrets (API keys, MCP tokens) are referenced via environment variables, never committed into `profiles.yml`.

### 6.3 Typed Job Handler Registry (`src/lib/worker/handlers/`)

```ts
export interface JobHandler<TPayload, TResult> {
  type: string;
  payloadSchema: z.ZodType<TPayload>;
  execute(ctx: JobContext<TPayload>): Promise<TResult>;
}
```

- Initial handlers:
  - `generate_article`: loads `taxonomy.yml` -> invokes harness -> stages Markdown -> runs `content/load` validation -> atomic publish -> reindex FTS5 -> updates `topics`.
  - `answer_question`: runs Context Preprocessor -> invokes harness -> writes `note_replies` -> updates `notes.status = 'answered'` -> reindex FTS5.
- Future handlers (`refresh_article`, `summarize_notes`, `batch_discover`) register in one map and automatically inherit queueing, retries, cancellation, logging, and UI visibility.

---

## 7. Resilient Note Anchoring & Q&A Context Pipeline

### 7.1 Dual Anchoring (Survives Article Edits)
1. **Render-time Block IDs**: Extend `src/lib/content/markdown.ts` with a lightweight rehype plugin that assigns deterministic `data-block-id` attributes to top-level Markdown blocks (`p`, `h2`–`h4`, `pre`, `blockquote`, `li`) based on normalized text hash + occurrence index.
2. **Capture on Hover / Select**:
   - Hovering a block lets the user annotate the whole block (`block_id` + block excerpt).
   - Selecting text additionally captures `{ quote_exact, quote_prefix (32 chars), quote_suffix (32 chars) }`.
3. **Re-anchoring on Load**:
   - Exact match by `block_id` + `quote_exact` -> attach inline.
   - Fallback fuzzy match via `quote_exact` + `prefix/suffix` in article text -> attach inline.
   - If removed from article -> render in the article's **Unanchored Notes** tray (never silently dropped).

### 7.2 Q&A Context Preprocessor (`src/lib/qa/context.ts`)
When a user queues a question, the preprocessor builds a deterministic, bounded context packet in priority order (never truncating the user's question):
1. User question + prior thread replies (always kept in full).
2. Anchored passage + immediate surrounding section (`H2`/`H3` scope).
3. Article frontmatter (title, summary, topics, `source.repos`).
4. Remaining article body (truncated cleanly if over budget).
5. Linked repo / DeepWiki hints passed to the harness so DeepWiki MCP fetches relevant repo context on demand.

---

## 8. Proposed Codebase Layout (Incremental Over Existing Repo)

```text
knowledge-sea/
├── config/
│   └── profiles.yml                 # Declarative harness + Web Search + DeepWiki MCP profiles
├── content/                         # Existing Markdown articles & taxonomy (unchanged contract)
├── docs/
│   ├── PRD.md
│   └── ARCHITECTURE.md
├── scripts/
│   ├── prepare.ts                   # Existing content validation / media sync
│   ├── worker.ts                    # New: background job worker daemon
│   └── reindex.ts                   # New: rebuild SQLite FTS5 index from content/ + notes
└── src/
    ├── app/
    │   ├── api/                     # Thin Route Handlers (articles, stars, notes, topics, jobs)
    │   ├── explore/                 # Topic exploration & backlog UI
    │   ├── queue/                   # Job queue monitor & log viewer UI
    │   └── articles/[slug]/         # Enhanced reader with hover/selection annotations & Q&A drawer
    └── lib/
        ├── content/                 # Existing schema/load/markdown (+ deterministic block IDs)
        ├── db/                      # SQLite connection, WAL pragmas, migration runner
        ├── store/                   # ArticleStore, StateStore, QueueStore
        ├── harness/                 # HarnessAdapter interface, registry, DeepSeekHarnessAdapter
        ├── qa/                      # Context preprocessor (token/char budgeting)
        └── worker/                  # Polling loop, lease manager, JobHandler registry
```

---

## 9. Failure Modes & Mitigations

| Failure Mode | Mitigation |
| --- | --- |
| Worker killed mid-generation | Lease expires -> stale sweeper requeues with backoff; staged files in `.data/staging/` are cleaned up; `content/articles/` stays clean. |
| DeepSeek / MCP hangs indefinitely | Per-job `AbortController` timeout kills child process group and records timeout error in `job_logs`. |
| Generated Markdown fails schema or contains unsafe HTML | Caught in staging by existing `schema.ts` + `rehype-sanitize` before atomic move; job marked `failed` with exact validation errors. |
| User clicks "Generate" or "Ask" twice | `idempotency_key` returns existing active job instead of running twice. |
| Article edited after notes were taken | Dual anchor (`block_id` + quote context) re-attaches; unresolvable anchors move to "Unanchored Notes" drawer. |
| SQLite lock contention between UI and Worker | WAL mode + `busy_timeout = 5000` + short transactions (never hold a DB transaction while calling DeepSeek/MCP). |
| Search index drifts after manual file edits | Filesystem mtime/hash check on load + explicit `scripts/reindex.ts` command. |
