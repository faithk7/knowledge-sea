use serde_json::{json, Value};

fn cmd(path: &str, args: &[&str], flags: &[&str]) -> Value {
    json!({ "path": path, "args": args, "flags": flags })
}

pub fn schema_manifest() -> Value {
    let commands = vec![
        json!({
            "path": "generate",
            "aliases": ["gen", "add"],
            "args": ["[GITHUB_URL]... (GitHub URL or owner/repo shorthand, max 5)"],
            "flags": ["--title", "--prompt|--prompt-file|--prompt-stdin", "--profile", "--topic (max 3)", "--tag (max 5)", "--backlog", "--if-exists <error|return>", "--idempotency-key", "--wait", "--stream", "--timeout <SECS>", "--cancel-on-timeout", "--no-sync"]
        }),
        cmd("topics list", &[], &["--status"]),
        cmd("topics enqueue", &["<topic-id>"], &["--wait", "--stream", "--timeout", "--cancel-on-timeout", "--no-sync"]),
        cmd("jobs list", &[], &["--status", "--limit"]),
        cmd("jobs get", &["<job-id>"], &[]),
        cmd("jobs logs", &["<job-id>"], &["--follow", "--since-id", "--limit"]),
        cmd("jobs wait", &["<job-id>"], &["--stream", "--timeout", "--cancel-on-timeout", "--no-sync"]),
        cmd("jobs cancel", &["<job-id>"], &[]),
        cmd("jobs retry", &["<job-id>"], &["--profile", "--prompt|--prompt-file", "--wait", "--stream", "--timeout", "--cancel-on-timeout", "--no-sync"]),
        cmd("jobs move", &["<job-id>", "<up|down>"], &[]),
        cmd("jobs delete", &["<job-id>"], &["--yes (required)"]),
        cmd("articles list", &[], &["--topic", "--tag", "--starred", "--notes", "--page", "--page-size"]),
        cmd("articles get", &["<slug>"], &["--part <full|meta|markdown|plain|html|headings|blocks|related>"]),
        cmd("articles star", &["<slug>"], &["--off"]),
        cmd("articles delete", &["<slug>"], &["--yes (required)"]),
        cmd("search", &["[query]"], &["--topic", "--tag", "--starred", "--notes", "--page", "--page-size"]),
        cmd("taxonomy", &[], &[]),
        cmd("notes list", &["<slug>"], &[]),
        cmd("notes create", &["<slug>"], &["--kind <note|question>", "--body|--body-file|--body-stdin", "--block-id", "--quote-exact", "--quote-prefix", "--quote-suffix", "--quote-raw", "--snippet-kind", "--snippet-language", "--block-index"]),
        cmd("notes update", &["<note-id>"], &["--body|--body-file", "--status <open|queued|answered|resolved>"]),
        cmd("notes reply", &["<note-id>"], &["--body|--body-file"]),
        cmd("notes reanchor", &["<note-id>"], &[]),
        cmd("notes delete", &["<note-id>"], &["--yes (required)"]),
        cmd("notes ask", &["<note-id>"], &["--question", "--commentary", "--profile", "--wait", "--stream", "--timeout", "--cancel-on-timeout"]),
        cmd("notes promote", &["<note-id>"], &["--profile", "--wait", "--stream", "--timeout", "--cancel-on-timeout"]),
        cmd("rewrite", &["<slug>"], &["--instruction|--instruction-file|--instruction-stdin", "--note-id", "--no-replies", "--no-deepwiki", "--resolve-notes", "--clear-notes", "--profile", "--wait", "--stream", "--timeout", "--cancel-on-timeout", "--no-sync"]),
        cmd("export targets", &[], &[]),
        cmd("export prepare", &["<slug>"], &["--target <wechat-mp|x-article>", "--output"]),
        cmd("export notes", &[], &["--slug", "--output"]),
        cmd("publish ku preflight", &["<slug>"], &["--publish-mode <create|update>", "--doc-id", "--title", "--repo-id", "--parent-doc-id", "--username", "--note-id", "--no-notes", "--no-replies", "--confirm-diagram-overwrite", "--reuse-existing-images", "--ku-bin-path"]),
        cmd("publish ku run", &["<slug>"], &["--publish-mode <create|update>", "--doc-id", "--title", "--repo-id", "--parent-doc-id", "--username", "--note-id", "--no-notes", "--no-replies", "--confirm-diagram-overwrite", "--reuse-existing-images", "--ku-bin-path", "--wait", "--stream", "--timeout", "--cancel-on-timeout"]),
        cmd("publish targets get", &["<slug>"], &[]),
        cmd("publish targets set", &["<slug>", "<target>"], &["--remote-id", "--remote-url", "--repo-id", "--parent-doc-id"]),
        cmd("publish settings get", &[], &[]),
        cmd("publish settings set", &[], &["--uuap-username", "--ku-repo-id", "--ku-parent-doc-id", "--ku-bin-path", "--json-input"]),
        cmd("validate", &[], &["--strict"]),
        cmd("reindex", &[], &[]),
        cmd("sync", &["<job-id>"], &[]),
        cmd("profiles list", &[], &[]),
        cmd("profiles show", &["<profile-id>"], &[]),
        cmd("doctor", &[], &[]),
        cmd("serve", &[], &["--port", "--no-worker"]),
        cmd("install-cli", &[], &["--bin-dir", "--target", "--force"]),
        cmd("schema", &[], &[]),
    ];

    json!({
        "name": "ks",
        "version": env!("CARGO_PKG_VERSION"),
        "description": "AI-agent-first CLI for Knowledge Sea with live daemon coexistence",
        "outputContract": {
            "defaultFormat": {
                "tty": "text",
                "nonTty": "json"
            },
            "formats": ["json", "jsonl", "md", "text"],
            "stdoutPurity": "Diagnostics, warnings, and tracing go exclusively to stderr. stdout contains only the structured payload (or NDJSON events for --stream).",
            "errorEnvelope": {
                "appliesTo": ["json", "jsonl"],
                "shape": {
                    "ok": false,
                    "error": {
                        "code": "string",
                        "exitCode": "integer",
                        "message": "string",
                        "details": "object|null (includes existingArticle/existingJob/existingTopic on repo conflicts)"
                    }
                }
            },
            "streamEvents": ["enqueued", "retried", "status", "log", "done", "error", "cancelled", "timeout"]
        },
        "exitCodes": {
            "0": "ok or deduplicated (--if-exists return)",
            "1": "runtime error or job failed",
            "2": "usage, validation, or missing --yes confirmation error",
            "3": "not found",
            "4": "conflict, already exists, or locked",
            "5": "provider, auth, or rate-limit error",
            "6": "wait timeout",
            "130": "interrupted by SIGINT/SIGTERM or cancelled"
        },
        "globalFlags": [
            { "flag": "--workspace <PATH>", "description": "Explicit Knowledge Sea workspace root (strict, never creates fallback skeleton)" },
            { "flag": "--format <json|jsonl|md|text>", "description": "Output format" },
            { "flag": "--json", "description": "Shorthand for --format json" },
            { "flag": "--mode <auto|client|direct>", "default": "auto", "description": "Use healthy daemon via HTTP (auto/client), or direct SQLite + content access (auto fallback/direct)" },
            { "flag": "--verbose", "description": "Enable tracing output on stderr" }
        ],
        "coexistence": {
            "runtimeFile": ".data/runtime.json",
            "healthEndpoint": "GET /api/health",
            "mutationHeader": "x-knowledge-sea-mutation: 1",
            "locks": {
                "content": ".data/content.lock",
                "worker": ".data/worker.lock"
            },
            "offlineWaitBehavior": "Acquires .data/worker.lock (LOCK_EX|LOCK_NB) and executes only the targeted job inline; if locked by another worker, seamlessly falls back to SQLite polling."
        },
        "safety": {
            "interactivePrompts": false,
            "stdinReadsOnlyOnExplicitFlags": ["--prompt-stdin", "--body-stdin", "--instruction-stdin"],
            "destructiveCommandsRequireYes": ["articles delete", "notes delete", "jobs delete"],
            "secretRedaction": "profiles and doctor expose only environment variable names and configured booleans, never secret values."
        },
        "commands": commands
    })
}
