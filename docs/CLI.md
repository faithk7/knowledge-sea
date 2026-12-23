# Knowledge Sea CLI (`ks`) Usage Guide

`ks` is the AI-agent-first CLI for Knowledge Sea. It shares the same binary as the macOS desktop app (`KS.app`) and coexists safely with a running desktop instance or headless server.

---

## 1. Installation & Quick Check

The `ks` command is a symlink to the packaged binary (`/Applications/KS.app/Contents/MacOS/knowledge-sea`):

```bash
# Install symlink at ~/.local/bin/ks (default)
/Applications/KS.app/Contents/MacOS/knowledge-sea install-cli

# Or specify a custom bin directory / overwrite an existing file
ks install-cli --bin-dir ~/.local/bin --force
```

Make sure `~/.local/bin` is in your `PATH`, then verify your environment:

```bash
ks --version
ks doctor
```

> Running the binary with no arguments launches the desktop GUI. Passing any subcommand runs the CLI; passing `--headless` (or setting `KNOWLEDGE_SEA_HEADLESS=1`) runs the headless HTTP daemon + worker.

---

## 2. Core Concepts

### Workspace Resolution
CLI commands use strict workspace detection (they never create a fallback empty skeleton). A valid workspace must contain `content/taxonomy.yml` and `config/profiles.yml`. Resolution order:

1. `--workspace <PATH>`
2. `KNOWLEDGE_SEA_ROOT` environment variable
3. Nearest ancestor of the current working directory containing workspace markers
4. Nearest ancestor of the `ks` binary containing workspace markers
5. `~/Developer/knowledge-sea`

### Runtime Routing & Live Coexistence (`--mode`)
`--mode` controls how `ks` talks to your workspace (default: `auto`):

- `auto` *(default)* — checks `.data/runtime.json` and probes `GET /api/health`. If `KS.app` or `ks serve` is running and healthy, `ks` sends HTTP requests to the daemon (including `x-knowledge-sea-mutation: 1` on writes). Otherwise, it opens `.data/knowledge-sea.db` and `content/` directly.
- `client` — requires a healthy running daemon; fails if none is running.
- `direct` — bypasses the daemon and reads/writes SQLite and Markdown files directly (coordinated via `.data/content.lock` and `.data/worker.lock`).

### Output Formats (`--format` / `--json`)
- **Interactive terminal (TTY):** defaults to `text`.
- **Piped / non-TTY (scripts & AI agents):** defaults to `json`.
- Explicit overrides: `--json` (shorthand for `--format json`), `--format jsonl`, `--format md`, `--format text`.
- **Clean stdout:** diagnostics, warnings, and `--verbose` / `RUST_LOG` traces always go to `stderr`.

### Waiting, Streaming & Offline Execution
Job-enqueueing commands return immediately by default. Add wait flags when you want synchronous execution:

- `--wait` — block until the job finishes (`done`, `failed`, or `cancelled`).
- `--stream` — emit NDJSON events on `stdout` (`enqueued`/`retried`, `status`, `log`, and terminal `done`/`error`/`cancelled`/`timeout`); implies `--wait`.
- `--timeout <SECS>` — stop waiting after N seconds (exit code `6`).
- `--cancel-on-timeout` — cancel the job if `--timeout` is reached.
- `--no-sync` — skip running `scripts/sync-article.mjs` after completion (available on `generate`, `topics enqueue`, `jobs wait`, `jobs retry`, and `rewrite`).

When waiting **offline** (no running daemon), `ks` acquires `.data/worker.lock` (`LOCK_EX|LOCK_NB`) and runs **only that targeted job inline** (`executionMode: "inline"`). If another worker holds the lock, it falls back seamlessly to polling SQLite (`executionMode: "sqlite-poll"`). Pressing `Ctrl+C` (`SIGINT`/`SIGTERM`) while waiting requests cancellation of the job and exits with `130`.

---

## 3. Global Options

Available before or after any subcommand:

| Flag | Description |
| --- | --- |
| `--workspace <PATH>` | Override workspace root directory (strict) |
| `--format <json\|jsonl\|md\|text>` | Force output format |
| `--json` | Shorthand for `--format json` |
| `--mode <auto\|client\|direct>` | Routing mode (default: `auto`) |
| `--verbose` | Enable diagnostic tracing on `stderr` |
| `-h`, `--help` | Show help (works on any subcommand) |
| `-V`, `--version` | Show CLI version |

---

## 4. Common Workflows

### Generate an article from a GitHub repo
```bash
# Enqueue using default analysis prompt & profile (deep-research-default)
ks generate owner/repo
# Aliases: ks gen ... / ks add ...

# Enqueue with full URL, custom prompt, taxonomy hints, and stream progress
ks generate https://github.com/vercel/next.js \
  --title "Next.js App Router Internals" \
  --prompt "Focus on RSC flight payload, caching layers, and router state." \
  --topic coding-agents \
  --tag architecture \
  --stream --timeout 3600

# Idempotent automation: exit 0 and return existing article/job/topic if repo already exists
ks generate owner/repo --if-exists return --json

# Save to backlog without starting a job yet
ks generate owner/repo --backlog

# Research a non-repo topic (both --title and a prompt source are required)
ks generate --title "MCP Transport Spec" --prompt-file ./brief.md --wait
cat brief.md | ks generate --title "MCP Transport Spec" --prompt-stdin
```

### Monitor and control jobs
```bash
ks jobs list --status running
ks jobs get <job-id>
ks jobs logs <job-id> --follow
ks jobs wait <job-id> --stream
ks jobs move <job-id> up
ks jobs cancel <job-id>
ks jobs retry <job-id> --profile deep-research-default --wait
ks jobs delete <job-id> --yes
```

### Browse, read, search, and star articles
```bash
ks articles list --starred --page 1 --page-size 20
ks articles list --topic coding-agents --tag architecture

# Search across articles (add --notes to include local notes/Q&A)
ks search "agent runtime" --notes --starred

# Read an article or extract a specific slice
ks articles get <slug> --part meta
ks articles get <slug> --part headings
ks articles get <slug> --part blocks      # block IDs for anchoring notes
ks articles get <slug> --part markdown    # raw Markdown
ks articles get <slug> --part plain       # plain text
ks articles get <slug> --part html
ks articles get <slug> --part related

# Star / unstar / delete (moves to .data/trash/)
ks articles star <slug>
ks articles star <slug> --off
ks articles delete <slug> --yes

# Inspect valid topics & tags
ks taxonomy
```

### Take notes, ask AI questions, and rewrite articles
```bash
# 1. Inspect block IDs to anchor a note or question
ks articles get <slug> --part blocks

# 2. Create a note or question
ks notes create <slug> \
  --kind question \
  --block-id <block-id> \
  --quote-exact "exact text from article" \
  --body "How does the lease sweeper handle clock skew?"

# 3. Ask AI to answer the note (default profile: repo-qa-default)
ks notes ask <note-id> --wait
# Append a follow-up question and ask in one command:
ks notes ask <note-id> --question "Can you cite the exact file and line?" --stream
# Request code commentary instead of standard Q&A:
ks notes ask <note-id> --commentary --wait

# Other note operations
ks notes list <slug>
ks notes reply <note-id> --body "Follow-up thought"
ks notes update <note-id> --status resolved
ks notes reanchor <note-id>
ks notes promote <note-id> --wait         # promote thread into a new article job
ks notes delete <note-id> --yes

# Rewrite an article in place using instructions and/or selected notes
ks rewrite <slug> \
  --instruction "Tighten the architecture section and add a failure-mode table." \
  --note-id <note-id-1> --note-id <note-id-2> \
  --resolve-notes \
  --stream
```

### Export & Publish (WeChat, X Article, Baidu Ku)
```bash
# Export
ks export targets
ks export prepare <slug> --target wechat-mp --output ./out/wechat.json
ks export prepare <slug> --target x-article --output ./out/x.json
ks export notes --output ./notes.md       # .md -> Markdown, .yml/.yaml -> YAML, else JSON
ks export notes --slug <slug> --format md

# Baidu Ku publish settings & targets
ks publish settings get
ks publish settings set \
  --uuap-username alice \
  --ku-repo-id <repo-id> \
  --ku-parent-doc-id <parent-doc-id>

ks publish targets get <slug>
ks publish targets set <slug> baidu-ku --remote-id <doc-id>

# Baidu Ku preflight & publish
ks publish ku preflight <slug> --publish-mode create
ks publish ku run <slug> --publish-mode create --stream
# Update an existing doc (mode defaults to "update" when --doc-id is passed)
ks publish ku run <slug> --doc-id <doc-id> --reuse-existing-images --wait
```

### Maintenance, Profiles, Server & Agent Schema
```bash
ks validate                 # validate frontmatter, taxonomy, links, assets
ks validate --strict        # fail on stale cross-article links & repairable frontmatter
ks reindex                  # rebuild SQLite FTS5 search index
ks sync <job-id>            # run scripts/sync-article.mjs for a completed generate job

ks profiles list            # inspect configured backends/profiles (secrets redacted)
ks profiles show deep-research-default

ks doctor                   # full workspace, DB, daemon, lock, tools & install check
ks serve --port 0           # start headless HTTP daemon + worker (prints KNOWLEDGE_SEA_URL=...)
ks serve --no-worker        # HTTP server only

ks schema                   # machine-readable JSON manifest of all commands & contracts
```

---

## 5. Complete Command Summary

| Command | Subcommands / Aliases | Key Flags |
| --- | --- | --- |
| `generate` | Aliases: `gen`, `add` | `[GITHUB_URL]...` (max 5), `--title`, `--prompt\|--prompt-file\|--prompt-stdin`, `--profile`, `--topic` (max 3), `--tag` (max 5), `--backlog`, `--if-exists <error\|return>`, `--idempotency-key`, wait flags |
| `topics` | `list`, `enqueue <topic-id>` | `--status`; wait flags on `enqueue` |
| `jobs` | `list`, `get`, `logs`, `wait`, `cancel`, `retry`, `move <id> <up\|down>`, `delete` | `--status`, `--limit`, `--follow`, `--since-id`, `--profile`, `--prompt\|--prompt-file`, `--yes`, wait flags |
| `articles` | `list`, `get <slug>`, `star <slug>`, `delete <slug>` | `--topic`, `--tag`, `--starred`, `--notes`, `--page`, `--page-size`, `--part <full\|meta\|markdown\|plain\|html\|headings\|blocks\|related>`, `--off`, `--yes` |
| `search` | `[query]` | `--topic`, `--tag`, `--starred`, `--notes`, `--page`, `--page-size` |
| `taxonomy` | — | — |
| `notes` | `list`, `create`, `update`, `reply`, `reanchor`, `delete`, `ask`, `promote` | `--kind <note\|question>`, `--body\|--body-file\|--body-stdin`, `--block-id`, `--quote-*`, `--snippet-*`, `--block-index`, `--status`, `--question`, `--commentary`, `--profile`, `--yes`, wait flags |
| `rewrite` | `<slug>` | `--instruction\|--instruction-file\|--instruction-stdin`, `--note-id`, `--no-replies`, `--no-deepwiki`, `--resolve-notes`, `--clear-notes`, `--profile`, wait flags |
| `export` | `targets`, `prepare <slug>`, `notes` | `--target <wechat-mp\|x-article>`, `--slug`, `--output` |
| `publish` | `ku preflight\|run`, `targets get\|set`, `settings get\|set` | `--publish-mode <create\|update>`, `--doc-id`, `--title`, `--repo-id`, `--parent-doc-id`, `--username`, `--note-id`, `--no-notes`, `--no-replies`, `--confirm-diagram-overwrite`, `--reuse-existing-images`, `--ku-bin-path`, wait flags |
| `validate` | — | `--strict` |
| `reindex` | — | — |
| `sync` | `<job-id>` | — |
| `profiles` | `list`, `show <profile-id>` | — |
| `doctor` | — | — |
| `serve` | — | `--port <PORT>`, `--no-worker` |
| `install-cli` | — | `--bin-dir <DIR>`, `--target <PATH>`, `--force` |
| `schema` | — | — |

---

## 6. AI Agent & Scripting Contract

### Exit Codes

| Code | Meaning |
| --- | --- |
| `0` | Success (or deduplicated / `--if-exists return`) |
| `1` | Runtime error or job failed |
| `2` | Usage error, validation error, or missing `--yes` confirmation |
| `3` | Resource not found |
| `4` | Conflict, already exists, or lock held |
| `5` | Provider, authentication, quota, or rate-limit error |
| `6` | Wait timeout reached |
| `130` | Interrupted by `SIGINT`/`SIGTERM` or job cancelled |

### JSON Error Envelope
In machine formats (`json` / `jsonl`), errors write a structured object to `stdout` and a human summary to `stderr`:

```json
{
  "ok": false,
  "error": {
    "code": "conflict",
    "exitCode": 4,
    "message": "...",
    "details": {
      "duplicateRepo": "https://github.com/owner/repo",
      "existingArticle": { "slug": "...", "title": "..." }
    }
  }
}
```

### Safety Guarantees
- **Never prompts interactively:** stdin is only read when `--prompt-stdin`, `--body-stdin`, or `--instruction-stdin` is explicitly passed.
- **Explicit confirmation for destructive actions:** `articles delete`, `notes delete`, and `jobs delete` require `--yes`.
- **Secret redaction:** `ks profiles` and `ks doctor` report only environment variable names and `configured: true|false`, never secret values. `ks publish settings set` rejects secret fields.
- **Self-discovery:** AI agents can run `ks schema` once to fetch the complete command list, flags, exit codes, and contracts as JSON.

---

## 7. Environment Variables

| Variable | Purpose |
| --- | --- |
| `KNOWLEDGE_SEA_ROOT` | Default workspace root path |
| `KNOWLEDGE_SEA_PORT` | Default port for `ks serve` / headless mode (`0` = ephemeral) |
| `KNOWLEDGE_SEA_HEADLESS=1` | Launch headless HTTP daemon + worker instead of desktop GUI |
| `KNOWLEDGE_SEA_WORKER_CONCURRENCY` | Override background worker concurrency |
| `KNOWLEDGE_SEA_BACKEND` | Temporarily override profile backend ID from `config/profiles.yml` |
| `KNOWLEDGE_SEA_MODEL` | Temporarily override profile model name |
| `KNOWLEDGE_SEA_DSH` | Override path to the `dsh` binary |
| `DEEPSEEK_HARNESS_COMMAND` | Override harness command used by the DeepSeek adapter |
| `GITHUB_TOKEN` / `GH_TOKEN` | GitHub API token for repo metadata lookup |
| `RUST_LOG` | Diagnostic log filter (written to `stderr`) |
