mod common;

use common::{setup_root, write_file};
use knowledge_sea_lib::app_state::AppState;
use knowledge_sea_lib::cli::output::{classify_job_failure_exit_code, EXIT_PROVIDER, EXIT_RUNTIME};
use knowledge_sea_lib::content::publish::with_content_publish_lock;
use knowledge_sea_lib::domain::JobStatus;
use knowledge_sea_lib::harness::mcp::repo_name_from_url;
use knowledge_sea_lib::server::start_server;
use knowledge_sea_lib::services::lock::{
    acquire_content_lock, try_acquire_exclusive_lock, try_acquire_worker_lock,
};
use knowledge_sea_lib::services::runtime::{
    build_runtime_info, cleanup_runtime_info, probe_daemon, read_runtime_info, runtime_file_path,
    write_runtime_info,
};
use knowledge_sea_lib::services::topics::{
    create_topic, CreateTopicOutcome, IfExistsMode, TopicInput, DEFAULT_ANALYSIS_PROMPT,
};
use knowledge_sea_lib::workspace::resolve_workspace_root_strict;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::time::{Duration, Instant};
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

fn prepare_cli_workspace() -> TempDir {
    let root = setup_root();
    let repo = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("repo root");
    fs::create_dir_all(root.path().join("config")).expect("config dir");
    let profiles_yaml = fs::read_to_string(repo.join("config/profiles.yml"))
        .expect("read profiles")
        .replace(
            "mcp_servers:\n        - name: deepwiki\n          enabled: true\n          url: https://mcp.deepwiki.com/mcp",
            "mcp_servers: []",
        );
    fs::write(root.path().join("config/profiles.yml"), profiles_yaml).expect("write profiles");
    fs::create_dir_all(root.path().join("scripts/publish")).expect("scripts/publish");
    for script in ["md_to_ku.py", "ku_publish_verify.py", "ku_bridge.py"] {
        fs::copy(
            repo.join("scripts/publish").join(script),
            root.path().join("scripts/publish").join(script),
        )
        .expect("copy publish script");
    }
    write_file(
        root.path(),
        "content/articles/repo-article/index.md",
        "---\nslug: repo-article\ntitle: Repo Article\nsummary: 已有仓库文章\ntopics: [agents]\ntags: [setup]\nlanguage: zh\nstatus: published\naccess: free\npublished_at: 2026-09-16\nsource:\n  origin: generated\n  repos: [https://github.com/vercel/next.js]\n---\n\n## 概览\n\n这是用于测试的正文段落。\n",
    );
    write_file(
        root.path(),
        "dist-desktop/index.html",
        "<!doctype html><html><body>ks</body></html>",
    );
    root
}

fn bin_path() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_knowledge-sea"))
}

fn run_ks(workspace: &Path, args: &[&str], envs: &[(&str, &str)]) -> Output {
    let mut cmd = Command::new(bin_path());
    cmd.arg("--workspace").arg(workspace);
    cmd.args(args);
    cmd.env("KNOWLEDGE_SEA_ROOT", workspace);
    for (k, v) in envs {
        cmd.env(k, v);
    }
    cmd.output().expect("execute knowledge-sea binary")
}

fn parse_stdout_json(output: &Output) -> Value {
    let stdout = String::from_utf8_lossy(&output.stdout);
    serde_json::from_str(&stdout).unwrap_or_else(|e| {
        panic!(
            "expected valid JSON on stdout (exit={:?}, err={e})\nstdout:\n{stdout}\nstderr:\n{}",
            output.status.code(),
            String::from_utf8_lossy(&output.stderr)
        )
    })
}

fn write_mock_script(dir: &Path, name: &str, body: &str) -> PathBuf {
    let path = dir.join(name);
    fs::write(&path, body).expect("write mock script");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = fs::metadata(&path).expect("meta").permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&path, perms).expect("chmod");
    }
    path
}

#[test]
fn clap_command_graph_is_valid() {
    use clap::CommandFactory;
    knowledge_sea_lib::cli::args::Cli::command().debug_assert();
}

#[test]
fn github_shorthand_and_url_canonicalization() {
    for (raw, expected) in [
        ("vercel/next.js", "vercel/next.js"),
        ("vercel/next.js/", "vercel/next.js"),
        ("vercel/next.js.git", "vercel/next.js"),
        ("Owner-1/My_Repo.rs", "owner-1/my_repo.rs"),
        ("github.com/vercel/next.js.git/", "vercel/next.js"),
        ("www.github.com/vercel/next.js/tree/main", "vercel/next.js"),
        ("https://github.com/vercel/next.js", "vercel/next.js"),
        ("http://www.github.com/vercel/next.js/", "vercel/next.js"),
    ] {
        assert_eq!(repo_name_from_url(raw), Some(expected.to_string()), "{raw}");
    }
    for bad in [
        "",
        "gitlab.com/org/repo",
        "github.com.evil/org/repo",
        "https://gitlab.com/org/repo",
        "foo/bar/baz",
        "/abs/path",
        "./rel/path",
        "../rel/path",
        "-owner/repo",
        "owner-/repo",
        "owner/..",
        "owner/.",
        "owner/.git",
        "owner/repo:main",
        "owner/repo?foo=bar",
        "owner/repo#frag",
        "https://github.com/only-owner",
        "https://user@github.com/owner/repo",
    ] {
        assert_eq!(repo_name_from_url(bad), None, "should reject: {bad}");
    }
}

#[test]
fn strict_workspace_resolution_never_creates_skeleton() {
    let empty = tempfile::tempdir().expect("tempdir");
    let err = resolve_workspace_root_strict(Some(empty.path())).unwrap_err();
    assert!(err.to_string().contains("content/taxonomy.yml"));
    assert!(!empty.path().join(".data").exists());
    assert!(!empty.path().join("content").exists());

    let missing = empty.path().join("does-not-exist");
    assert!(resolve_workspace_root_strict(Some(&missing)).is_err());
    assert!(!missing.exists());
}

#[test]
fn shared_topics_service_validation_idempotency_and_three_way_conflicts() {
    let root = prepare_cli_workspace();
    let state = AppState::open(
        root.path().to_path_buf(),
        root.path().join("dist-desktop"),
        0,
    )
    .expect("state");

    // Max 5 repos, <=3 topics, <=5 tags
    let err = create_topic(
        &state,
        TopicInput {
            title: String::new(),
            prompt: String::new(),
            repos: (0..6).map(|i| format!("org/repo-{i}")).collect(),
            profile_id: "deep-research-default".into(),
            suggested_topics: vec![],
            suggested_tags: vec![],
            enqueue: true,
            idempotency_key: None,
            if_exists: IfExistsMode::Error,
        },
    )
    .unwrap_err();
    assert_eq!(err.status, 400);

    let err = create_topic(
        &state,
        TopicInput {
            title: "t".into(),
            prompt: "p".into(),
            repos: vec![],
            profile_id: "deep-research-default".into(),
            suggested_topics: vec!["a".into(), "b".into(), "c".into(), "d".into()],
            suggested_tags: vec![],
            enqueue: true,
            idempotency_key: None,
            if_exists: IfExistsMode::Error,
        },
    )
    .unwrap_err();
    assert_eq!(err.status, 400);

    let err = create_topic(
        &state,
        TopicInput {
            title: "t".into(),
            prompt: "p".into(),
            repos: vec![],
            profile_id: "deep-research-default".into(),
            suggested_topics: vec![],
            suggested_tags: (0..6).map(|i| format!("t{i}")).collect(),
            enqueue: true,
            idempotency_key: None,
            if_exists: IfExistsMode::Error,
        },
    )
    .unwrap_err();
    assert_eq!(err.status, 400);

    // 1) Published article conflict via owner/repo shorthand
    let article_conflict = create_topic(
        &state,
        TopicInput {
            title: String::new(),
            prompt: String::new(),
            repos: vec!["vercel/next.js".into()],
            profile_id: "deep-research-default".into(),
            suggested_topics: vec![],
            suggested_tags: vec![],
            enqueue: true,
            idempotency_key: None,
            if_exists: IfExistsMode::Error,
        },
    )
    .unwrap_err();
    assert_eq!(article_conflict.status, 409);
    assert_eq!(
        article_conflict.details.as_ref().unwrap()["existingArticle"]["slug"],
        "repo-article"
    );

    // --if-exists return returns existing article with ok outcome
    let existing = create_topic(
        &state,
        TopicInput {
            title: String::new(),
            prompt: String::new(),
            repos: vec!["vercel/next.js.git".into()],
            profile_id: "deep-research-default".into(),
            suggested_topics: vec![],
            suggested_tags: vec![],
            enqueue: true,
            idempotency_key: None,
            if_exists: IfExistsMode::Return,
        },
    )
    .expect("if-exists return");
    match existing {
        CreateTopicOutcome::Existing { kind, .. } => assert_eq!(kind, "article"),
        other => panic!("expected Existing article, got {other:?}"),
    }

    // Blank title defaults to owner/repo and blank prompt defaults to default-analysis.md
    let created = create_topic(
        &state,
        TopicInput {
            title: String::new(),
            prompt: String::new(),
            repos: vec!["openai/codex".into()],
            profile_id: "deep-research-default".into(),
            suggested_topics: vec!["agents".into()],
            suggested_tags: vec!["setup".into()],
            enqueue: true,
            idempotency_key: Some("custom-key-1".into()),
            if_exists: IfExistsMode::Error,
        },
    )
    .expect("create topic");
    let (topic, job) = match created {
        CreateTopicOutcome::Created {
            status,
            topic: Some(topic),
            job: Some(job),
            deduplicated,
        } => {
            assert_eq!(status, 202);
            assert!(!deduplicated);
            (topic, job)
        }
        other => panic!("expected Created, got {other:?}"),
    };
    assert_eq!(topic.title, "openai/codex");
    assert_eq!(topic.repos, vec!["https://github.com/openai/codex"]);
    assert_eq!(topic.prompt, DEFAULT_ANALYSIS_PROMPT.trim());
    assert_eq!(job.idempotency_key.as_deref(), Some("custom-key-1"));

    // Same custom idempotency key deduplicates
    let dedup = create_topic(
        &state,
        TopicInput {
            title: "other title".into(),
            prompt: "other prompt".into(),
            repos: vec!["openai/codex".into()],
            profile_id: "deep-research-default".into(),
            suggested_topics: vec![],
            suggested_tags: vec![],
            enqueue: true,
            idempotency_key: Some("custom-key-1".into()),
            if_exists: IfExistsMode::Error,
        },
    )
    .expect("dedup");
    match dedup {
        CreateTopicOutcome::Created {
            status,
            job: Some(j),
            deduplicated,
            ..
        } => {
            assert_eq!(status, 200);
            assert!(deduplicated);
            assert_eq!(j.id, job.id);
        }
        other => panic!("expected dedup, got {other:?}"),
    }

    // 2) Active job conflict with different idempotency key
    let job_conflict = create_topic(
        &state,
        TopicInput {
            title: "different".into(),
            prompt: "different".into(),
            repos: vec!["https://github.com/openai/codex.git".into()],
            profile_id: "deep-research-default".into(),
            suggested_topics: vec![],
            suggested_tags: vec![],
            enqueue: true,
            idempotency_key: Some("custom-key-2".into()),
            if_exists: IfExistsMode::Error,
        },
    )
    .unwrap_err();
    assert_eq!(job_conflict.status, 409);
    assert_eq!(
        job_conflict.details.as_ref().unwrap()["existingJob"]["id"],
        job.id
    );

    // 3) Backlog topic conflict
    let backlog = create_topic(
        &state,
        TopicInput {
            title: String::new(),
            prompt: String::new(),
            repos: vec!["anthropics/claude-code".into()],
            profile_id: "deep-research-default".into(),
            suggested_topics: vec![],
            suggested_tags: vec![],
            enqueue: false,
            idempotency_key: None,
            if_exists: IfExistsMode::Error,
        },
    )
    .expect("backlog create");
    let backlog_id = match backlog {
        CreateTopicOutcome::Created {
            status: 201,
            topic: Some(t),
            job: None,
            ..
        } => t.id,
        other => panic!("expected backlog Created, got {other:?}"),
    };
    let topic_conflict = create_topic(
        &state,
        TopicInput {
            title: String::new(),
            prompt: String::new(),
            repos: vec!["anthropics/claude-code".into()],
            profile_id: "deep-research-default".into(),
            suggested_topics: vec![],
            suggested_tags: vec![],
            enqueue: false,
            idempotency_key: None,
            if_exists: IfExistsMode::Error,
        },
    )
    .unwrap_err();
    assert_eq!(topic_conflict.status, 409);
    assert_eq!(
        topic_conflict.details.as_ref().unwrap()["existingTopic"]["id"],
        backlog_id
    );
}

#[test]
fn cross_process_file_locks_contend_and_release() {
    let root = prepare_cli_workspace();
    let content_lock = acquire_content_lock(root.path()).expect("content lock");
    assert!(
        try_acquire_exclusive_lock(content_lock.path())
            .expect("probe")
            .is_none(),
        "second handle should observe content.lock contention"
    );
    drop(content_lock);
    assert!(
        try_acquire_exclusive_lock(&root.path().join(".data/content.lock"))
            .expect("reacquire")
            .is_some()
    );

    let worker_lock = try_acquire_worker_lock(root.path())
        .expect("worker lock")
        .expect("acquired");
    assert!(
        try_acquire_worker_lock(root.path())
            .expect("worker probe")
            .is_none(),
        "second handle should observe worker.lock contention"
    );
    drop(worker_lock);
    assert!(try_acquire_worker_lock(root.path())
        .expect("reacquire worker")
        .is_some());

    let value = with_content_publish_lock(root.path(), || Ok(42)).expect("publish lock");
    assert_eq!(value, 42);
}

#[test]
fn classify_provider_and_runtime_failure_exit_codes() {
    assert_eq!(
        classify_job_failure_exit_code(Some("insufficient_quota: billing limit")),
        EXIT_PROVIDER
    );
    assert_eq!(
        classify_job_failure_exit_code(Some("缺少 DEEPSEEK_API_KEY（backend=deepseek-official）")),
        EXIT_PROVIDER
    );
    assert_eq!(
        classify_job_failure_exit_code(Some("模型服务限流（429）")),
        EXIT_PROVIDER
    );
    assert_eq!(
        classify_job_failure_exit_code(Some("request id 429035 failed unexpectedly")),
        EXIT_RUNTIME
    );
    assert_eq!(classify_job_failure_exit_code(None), EXIT_RUNTIME);
}

#[tokio::test]
async fn health_endpoint_runtime_json_lifecycle_and_no_clobber() {
    let root = prepare_cli_workspace();
    let state = AppState::open(
        root.path().to_path_buf(),
        root.path().join("dist-desktop"),
        0,
    )
    .expect("state");
    state.set_worker_concurrency(3);
    let shutdown = CancellationToken::new();
    let handle = start_server(state.clone(), shutdown).await.expect("start server");

    let rt_path = runtime_file_path(root.path());
    assert!(rt_path.is_file(), "runtime.json should be written on server start");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&rt_path).expect("meta").permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "runtime.json should have mode 0600");
    }

    let (info, health) = probe_daemon(root.path()).await.expect("probe healthy daemon");
    assert!(health.ok);
    assert_eq!(health.pid, std::process::id());
    assert_eq!(health.port, handle.addr.port());
    assert_eq!(health.worker_concurrency, 3);
    assert_eq!(
        fs::canonicalize(&health.workspace_root).unwrap(),
        fs::canonicalize(root.path()).unwrap()
    );
    assert_eq!(info.instance_id.len(), 36);

    // Cleanup with mismatched instance_id must NOT delete active runtime.json
    cleanup_runtime_info(root.path(), "other-instance", std::process::id());
    assert!(rt_path.is_file());

    // Newer instance overwrite prevents old guard from deleting newer file
    let newer = build_runtime_info(root.path(), "127.0.0.1", 45678, false);
    write_runtime_info(root.path(), &newer).expect("write newer");
    handle.shutdown().await;
    let remaining = read_runtime_info(root.path()).expect("newer runtime.json preserved");
    assert_eq!(remaining.instance_id, newer.instance_id);

    // Clean up newer explicitly
    cleanup_runtime_info(root.path(), &newer.instance_id, newer.pid);
    assert!(!rt_path.exists());
}

#[tokio::test]
async fn cli_routes_through_live_daemon_and_falls_back_on_stale_runtime() {
    let root = prepare_cli_workspace();
    let state = AppState::open(
        root.path().to_path_buf(),
        root.path().join("dist-desktop"),
        0,
    )
    .expect("state");
    state.sync_search_index().expect("sync");
    let handle = start_server(state.clone(), CancellationToken::new())
        .await
        .expect("start server");

    // Live daemon via --mode client: star article mutates via HTTP with mutation header
    let star_out = tokio::task::spawn_blocking({
        let root_path = root.path().to_path_buf();
        move || run_ks(&root_path, &["--mode", "client", "--json", "articles", "star", "existing"], &[])
    })
    .await
    .unwrap();
    assert_eq!(star_out.status.code(), Some(0), "stderr={}", String::from_utf8_lossy(&star_out.stderr));
    let star_json = parse_stdout_json(&star_out);
    assert_eq!(star_json["ok"], true);
    assert_eq!(star_json["starred"], true);
    assert!(state.state.is_starred("existing").unwrap());

    // Doctor detects live daemon
    let doc_out = tokio::task::spawn_blocking({
        let root_path = root.path().to_path_buf();
        move || run_ks(&root_path, &["--json", "doctor"], &[])
    })
    .await
    .unwrap();
    assert_eq!(doc_out.status.code(), Some(0));
    let doc_json = parse_stdout_json(&doc_out);
    assert_eq!(doc_json["daemon"]["healthy"], true);
    assert_eq!(doc_json["daemon"]["port"], handle.addr.port());

    handle.shutdown().await;

    // Write a stale runtime.json pointing at an unused port -> --mode client fails, --mode auto falls back
    let mut stale = build_runtime_info(root.path(), "127.0.0.1", 1, false);
    stale.pid = 999_999;
    write_runtime_info(root.path(), &stale).expect("write stale");

    let client_out = tokio::task::spawn_blocking({
        let root_path = root.path().to_path_buf();
        move || run_ks(&root_path, &["--mode", "client", "--json", "taxonomy"], &[])
    })
    .await
    .unwrap();
    assert_eq!(client_out.status.code(), Some(1));
    let err_json = parse_stdout_json(&client_out);
    assert_eq!(err_json["ok"], false);

    let auto_out = tokio::task::spawn_blocking({
        let root_path = root.path().to_path_buf();
        move || run_ks(&root_path, &["--mode", "auto", "--json", "taxonomy"], &[])
    })
    .await
    .unwrap();
    assert_eq!(auto_out.status.code(), Some(0));
    let tax_json = parse_stdout_json(&auto_out);
    assert_eq!(tax_json["ok"], true);
    assert!(tax_json["topics"].as_array().unwrap().len() >= 2);
}

#[test]
fn cli_offline_wait_stream_inline_and_worker_lock_fallback_timeout() {
    let root = prepare_cli_workspace();
    let mock_dir = tempfile::tempdir().expect("mock dir");

    // 1) Mock answer command -> inline notes ask --wait --stream
    let answer_script = write_mock_script(
        mock_dir.path(),
        "mock-answer.sh",
        "#!/bin/sh\ncat >/dev/null\necho '{\"outputText\":\"这是模拟回答。\",\"citations\":[]}'\n",
    );

    let note_out = run_ks(
        root.path(),
        &[
            "--mode",
            "direct",
            "--json",
            "notes",
            "create",
            "existing",
            "--kind",
            "question",
            "--body",
            "这个模块如何工作？",
        ],
        &[],
    );
    assert_eq!(note_out.status.code(), Some(0), "stderr={}", String::from_utf8_lossy(&note_out.stderr));
    let note_id = parse_stdout_json(&note_out)["note"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    let ask_out = run_ks(
        root.path(),
        &[
            "--mode",
            "direct",
            "--verbose",
            "notes",
            "ask",
            &note_id,
            "--wait",
            "--stream",
        ],
        &[("DEEPSEEK_HARNESS_COMMAND", answer_script.to_str().unwrap())],
    );
    assert_eq!(
        ask_out.status.code(),
        Some(0),
        "stdout={}\nstderr={}",
        String::from_utf8_lossy(&ask_out.stdout),
        String::from_utf8_lossy(&ask_out.stderr)
    );
    let stdout = String::from_utf8_lossy(&ask_out.stdout);
    let events: Vec<Value> = stdout
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).expect("valid NDJSON event"))
        .collect();
    assert!(events.iter().any(|e| e["event"] == "enqueued"));
    assert!(events.iter().any(|e| e["event"] == "done" && e["executionMode"] == "inline"));

    // 2) Mock generate_article command -> generate --wait --no-sync
    let gen_script = write_mock_script(
        mock_dir.path(),
        "mock-gen.sh",
        r#"#!/bin/sh
cat >/dev/null
cat <<'EOF'
---
slug: mock-codex-article
title: Mock Codex Article
summary: 一篇由测试 Mock Harness 生成的架构分析文章。
topics: [agents]
tags: [setup]
language: zh
status: published
access: free
published_at: 2026-09-20
source:
  origin: generated
  repos: [https://github.com/openai/mock-codex]
---

## 机制：任务调度

```mermaid
flowchart TD
  accTitle: 任务调度流程
  A["接收输入"] --> B["解析任务"]
  B --> C["执行调度"]
  C --> D["发布结果"]
```

以上流程展示了核心任务调度链路。
EOF
"#,
    );
    let gen_out = run_ks(
        root.path(),
        &[
            "--mode",
            "direct",
            "--json",
            "generate",
            "openai/mock-codex",
            "--wait",
            "--no-sync",
        ],
        &[("DEEPSEEK_HARNESS_COMMAND", gen_script.to_str().unwrap())],
    );
    assert_eq!(
        gen_out.status.code(),
        Some(0),
        "stdout={}\nstderr={}",
        String::from_utf8_lossy(&gen_out.stdout),
        String::from_utf8_lossy(&gen_out.stderr)
    );
    let gen_json = parse_stdout_json(&gen_out);
    assert_eq!(gen_json["executionMode"], "inline");
    assert_eq!(gen_json["job"]["status"], "done");
    assert!(root
        .path()
        .join("content/articles/mock-codex-article/index.md")
        .is_file());

    // 3) Provider failure -> exit code 5
    let provider_fail = write_mock_script(
        mock_dir.path(),
        "mock-quota.sh",
        "#!/bin/sh\ncat >/dev/null\necho 'insufficient_quota: out of balance' >&2\nexit 1\n",
    );
    let note_out2 = run_ks(
        root.path(),
        &[
            "--mode",
            "direct",
            "--json",
            "notes",
            "create",
            "existing",
            "--kind",
            "question",
            "--body",
            "测试配额错误",
        ],
        &[],
    );
    let note_id2 = parse_stdout_json(&note_out2)["note"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let fail5 = run_ks(
        root.path(),
        &["--mode", "direct", "--json", "notes", "ask", &note_id2, "--wait"],
        &[("DEEPSEEK_HARNESS_COMMAND", provider_fail.to_str().unwrap())],
    );
    assert_eq!(
        fail5.status.code(),
        Some(5),
        "stdout={}\nstderr={}",
        String::from_utf8_lossy(&fail5.stdout),
        String::from_utf8_lossy(&fail5.stderr)
    );
    assert_eq!(parse_stdout_json(&fail5)["error"]["exitCode"], 5);

    // 3b) --stream on failing job emits pure NDJSON event lines (no duplicate error envelope on stdout)
    let fail5_stream = run_ks(
        root.path(),
        &[
            "--mode",
            "direct",
            "notes",
            "ask",
            &note_id2,
            "--wait",
            "--stream",
        ],
        &[("DEEPSEEK_HARNESS_COMMAND", provider_fail.to_str().unwrap())],
    );
    assert_eq!(fail5_stream.status.code(), Some(5));
    let stream_stdout = String::from_utf8_lossy(&fail5_stream.stdout);
    let stream_events: Vec<Value> = stream_stdout
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).expect("valid NDJSON event"))
        .collect();
    assert!(!stream_events.is_empty());
    assert!(
        stream_events.iter().all(|e| e.get("event").is_some()),
        "all --stream lines must have an event field, got: {stream_stdout}"
    );
    assert!(stream_events
        .iter()
        .any(|e| e["event"] == "error" && e["exitCode"] == 5));

    // 3c) Inline --wait --timeout 1 --cancel-on-timeout against a sleeping harness cleanly cancels and exits 6
    let sleeping_script = write_mock_script(
        mock_dir.path(),
        "mock-sleep.sh",
        "#!/bin/sh\ncat >/dev/null\nsleep 30\n",
    );
    let note_out3 = run_ks(
        root.path(),
        &[
            "--mode",
            "direct",
            "--json",
            "notes",
            "create",
            "existing",
            "--kind",
            "question",
            "--body",
            "测试超时优雅取消",
        ],
        &[],
    );
    let note_id3 = parse_stdout_json(&note_out3)["note"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let timeout_start = Instant::now();
    let inline_timeout = run_ks(
        root.path(),
        &[
            "--mode",
            "direct",
            "--json",
            "notes",
            "ask",
            &note_id3,
            "--wait",
            "--timeout",
            "1",
            "--cancel-on-timeout",
        ],
        &[("DEEPSEEK_HARNESS_COMMAND", sleeping_script.to_str().unwrap())],
    );
    assert!(
        timeout_start.elapsed() < Duration::from_secs(10),
        "inline timeout should return promptly without waiting for sleep 30"
    );
    assert_eq!(
        inline_timeout.status.code(),
        Some(6),
        "stdout={}\nstderr={}",
        String::from_utf8_lossy(&inline_timeout.stdout),
        String::from_utf8_lossy(&inline_timeout.stderr)
    );
    let inline_timeout_json = parse_stdout_json(&inline_timeout);
    assert_eq!(inline_timeout_json["error"]["exitCode"], 6);
    let inline_job_status = inline_timeout_json["error"]["details"]["job"]["status"]
        .as_str()
        .unwrap_or("");
    assert_eq!(
        inline_job_status, "cancelled",
        "inline job should finalize as cancelled, got: {inline_job_status}"
    );

    // 4) Generic failure -> exit code 1 (enqueue job with unknown job type directly)
    let state = AppState::open(
        root.path().to_path_buf(),
        root.path().join("dist-desktop"),
        0,
    )
    .expect("state");
    let (bad_job, _) = state
        .queue
        .enqueue_job("unknown_job_type", &json!({}), "deep-research-default", None, None, Some(1), None)
        .expect("enqueue bad");
    let fail1 = run_ks(
        root.path(),
        &["--mode", "direct", "--json", "jobs", "wait", &bad_job.id],
        &[],
    );
    assert_eq!(fail1.status.code(), Some(1));
    assert_eq!(parse_stdout_json(&fail1)["error"]["exitCode"], 1);

    // 5) Worker lock held -> falls back to sqlite-poll and hits timeout (exit code 6)
    let (queued_job, _) = state
        .queue
        .enqueue_job(
            "answer_question",
            &json!({ "noteId": note_id }),
            "repo-qa-default",
            None,
            None,
            Some(1),
            None,
        )
        .expect("enqueue queued");
    let lock = try_acquire_worker_lock(root.path())
        .expect("lock")
        .expect("acquired");
    let start = Instant::now();
    let timeout_out = run_ks(
        root.path(),
        &[
            "--mode",
            "direct",
            "--json",
            "jobs",
            "wait",
            &queued_job.id,
            "--timeout",
            "0",
            "--cancel-on-timeout",
        ],
        &[],
    );
    assert!(start.elapsed() < Duration::from_secs(5));
    assert_eq!(timeout_out.status.code(), Some(6));
    assert_eq!(parse_stdout_json(&timeout_out)["error"]["exitCode"], 6);
    assert_eq!(
        state.queue.get_job(&queued_job.id).unwrap().unwrap().status,
        JobStatus::Cancelled
    );
    drop(lock);
}

#[test]
fn cli_exit_codes_yes_guard_redaction_and_full_command_surface() {
    let root = prepare_cli_workspace();
    let out_dir = tempfile::tempdir().expect("out dir");
    let canary = "ks-super-secret-canary-987654321";

    // Exit code 2: clap parse error in JSON mode emits JSON envelope on stdout
    let bad_arg = run_ks(root.path(), &["--json", "articles", "nonexistent-sub"], &[]);
    assert_eq!(bad_arg.status.code(), Some(2));
    assert_eq!(parse_stdout_json(&bad_arg)["error"]["exitCode"], 2);

    // Exit code 2: missing --yes on destructive commands
    for args in [
        &["--mode", "direct", "--json", "articles", "delete", "existing"][..],
        &["--mode", "direct", "--json", "notes", "delete", "abc"][..],
        &["--mode", "direct", "--json", "jobs", "delete", "abc"][..],
    ] {
        let out = run_ks(root.path(), args, &[]);
        assert_eq!(out.status.code(), Some(2), "{args:?}");
        assert_eq!(parse_stdout_json(&out)["error"]["code"], "confirmation_required");
    }

    // Exit code 3: not found
    let nf = run_ks(root.path(), &["--mode", "direct", "--json", "articles", "get", "missing-slug"], &[]);
    assert_eq!(nf.status.code(), Some(3));
    assert_eq!(parse_stdout_json(&nf)["error"]["exitCode"], 3);

    // Exit code 4: conflict includes existingArticle
    let conflict = run_ks(root.path(), &["--mode", "direct", "--json", "generate", "vercel/next.js"], &[]);
    assert_eq!(conflict.status.code(), Some(4));
    let cj = parse_stdout_json(&conflict);
    assert_eq!(cj["error"]["exitCode"], 4);
    assert_eq!(cj["error"]["details"]["existingArticle"]["slug"], "repo-article");

    // --if-exists return -> exit code 0
    let ok_existing = run_ks(
        root.path(),
        &["--mode", "direct", "--json", "generate", "vercel/next.js", "--if-exists", "return"],
        &[],
    );
    assert_eq!(ok_existing.status.code(), Some(0));
    assert_eq!(parse_stdout_json(&ok_existing)["existed"], true);

    // Secret redaction in profiles list/show and doctor
    for args in [
        &["--json", "profiles", "list"][..],
        &["--json", "profiles", "show", "deep-research-default"][..],
        &["--json", "doctor"][..],
    ] {
        let out = run_ks(root.path(), args, &[("ONEAPI_COMATE_API_KEY", canary)]);
        assert_eq!(out.status.code(), Some(0), "{args:?}");
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(!stdout.contains(canary), "secret leaked in stdout for {args:?}");
        assert!(!stderr.contains(canary), "secret leaked in stderr for {args:?}");
        let j = parse_stdout_json(&out);
        if args[1] == "profiles" && args[2] == "show" {
            assert_eq!(j["profile"]["backend"]["apiKeyConfigured"], true);
            assert_eq!(j["profile"]["backend"]["apiKeyEnv"], "ONEAPI_COMATE_API_KEY");
        }
    }

    // Schema manifest
    let schema = run_ks(root.path(), &["--json", "schema"], &[]);
    assert_eq!(schema.status.code(), Some(0));
    let sj = parse_stdout_json(&schema);
    assert_eq!(sj["name"], "ks");
    assert!(sj["commands"].as_array().unwrap().len() >= 30);
    let stream_events_schema: Vec<&str> = sj["outputContract"]["streamEvents"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    for expected in ["enqueued", "retried", "status", "log", "done", "error", "cancelled", "timeout"] {
        assert!(
            stream_events_schema.contains(&expected),
            "schema streamEvents missing {expected}"
        );
    }

    // Validate failure emits strictly ONE valid JSON object on stdout (no trailing error envelope)
    let invalid_ws = prepare_cli_workspace();
    write_file(
        invalid_ws.path(),
        "content/articles/broken/index.md",
        "---\nslug: broken\ntitle: Broken\n---\nmissing required fields\n",
    );
    let val_fail = run_ks(invalid_ws.path(), &["--json", "validate"], &[]);
    assert_eq!(val_fail.status.code(), Some(1));
    let val_fail_json = parse_stdout_json(&val_fail);
    assert_eq!(val_fail_json["ok"], false);
    assert!(!val_fail_json["fatalErrors"].as_array().unwrap().is_empty());

    // Validate & Reindex
    let val = run_ks(root.path(), &["--json", "validate"], &[]);
    assert_eq!(val.status.code(), Some(0));
    assert_eq!(parse_stdout_json(&val)["articleCount"], 2);
    let reidx = run_ks(root.path(), &["--json", "reindex"], &[]);
    assert_eq!(reidx.status.code(), Some(0));
    assert_eq!(parse_stdout_json(&reidx)["articleCount"], 2);

    // Search & Articles --part
    let search = run_ks(root.path(), &["--mode", "direct", "--json", "search", "概览"], &[]);
    assert_eq!(search.status.code(), Some(0));
    assert_eq!(parse_stdout_json(&search)["total"], 1);
    for part in ["full", "meta", "markdown", "plain", "html", "headings", "blocks", "related"] {
        let p = run_ks(
            root.path(),
            &["--mode", "direct", "--json", "articles", "get", "repo-article", "--part", part],
            &[],
        );
        assert_eq!(p.status.code(), Some(0), "part={part}");
        assert_eq!(parse_stdout_json(&p)["ok"], true, "part={part}");
    }

    // Export targets, prepare, notes
    let exp_t = run_ks(root.path(), &["--mode", "direct", "--json", "export", "targets"], &[]);
    assert_eq!(exp_t.status.code(), Some(0));
    assert_eq!(parse_stdout_json(&exp_t)["targets"].as_array().unwrap().len(), 3);

    let prep_file = out_dir.path().join("wechat.json");
    let exp_p = run_ks(
        root.path(),
        &[
            "--mode",
            "direct",
            "--json",
            "export",
            "prepare",
            "repo-article",
            "--target",
            "wechat-mp",
            "--output",
            prep_file.to_str().unwrap(),
        ],
        &[],
    );
    assert_eq!(exp_p.status.code(), Some(0));
    assert!(prep_file.is_file());

    // Notes create / update / reply / reanchor / promote / export / delete
    let created = run_ks(
        root.path(),
        &[
            "--mode",
            "direct",
            "--json",
            "notes",
            "create",
            "repo-article",
            "--kind",
            "note",
            "--body",
            "测试笔记",
            "--quote-exact",
            "用于测试的正文段落",
        ],
        &[],
    );
    assert_eq!(created.status.code(), Some(0));
    let nid = parse_stdout_json(&created)["note"]["id"].as_str().unwrap().to_string();

    assert_eq!(
        run_ks(root.path(), &["--mode", "direct", "--json", "notes", "update", &nid, "--status", "resolved"], &[])
            .status
            .code(),
        Some(0)
    );
    assert_eq!(
        run_ks(root.path(), &["--mode", "direct", "--json", "notes", "reply", &nid, "--body", "追问"], &[])
            .status
            .code(),
        Some(0)
    );
    assert_eq!(
        run_ks(root.path(), &["--mode", "direct", "--json", "notes", "reanchor", &nid], &[])
            .status
            .code(),
        Some(0)
    );
    let md_notes = out_dir.path().join("notes.md");
    assert_eq!(
        run_ks(root.path(), &["--mode", "direct", "--json", "export", "notes", "--output", md_notes.to_str().unwrap()], &[])
            .status
            .code(),
        Some(0)
    );
    assert!(fs::read_to_string(&md_notes).unwrap().contains("测试笔记"));

    // Rewrite enqueue
    let rw = run_ks(
        root.path(),
        &["--mode", "direct", "--json", "rewrite", "repo-article", "--instruction", "补充细节", "--note-id", &nid],
        &[],
    );
    assert_eq!(rw.status.code(), Some(0));
    assert_eq!(parse_stdout_json(&rw)["job"]["type"], "rewrite_article");

    // Publish targets & settings (including secret rejection)
    assert_eq!(
        run_ks(
            root.path(),
            &["--mode", "direct", "--json", "publish", "targets", "set", "repo-article", "baidu-ku", "--remote-id", "doc-123"],
            &[],
        )
        .status
        .code(),
        Some(0)
    );
    let pt = run_ks(root.path(), &["--mode", "direct", "--json", "publish", "targets", "get", "repo-article"], &[]);
    assert_eq!(pt.status.code(), Some(0));
    assert_eq!(parse_stdout_json(&pt)["targets"][0]["remoteId"], "doc-123");

    let secret_rej = run_ks(
        root.path(),
        &["--mode", "direct", "--json", "publish", "settings", "set", "--json-input", r#"{"apiToken":"bad"}"#],
        &[],
    );
    assert_eq!(secret_rej.status.code(), Some(2));

    // Ku preflight (offline dry run)
    let pf = run_ks(
        root.path(),
        &["--mode", "direct", "--json", "publish", "ku", "preflight", "repo-article", "--publish-mode", "create", "--title", "Repo Article"],
        &[],
    );
    assert_eq!(pf.status.code(), Some(0), "stderr={}", String::from_utf8_lossy(&pf.stderr));
    assert_eq!(parse_stdout_json(&pf)["ok"], true);

    // Notes delete with --yes
    assert_eq!(
        run_ks(root.path(), &["--mode", "direct", "--json", "notes", "delete", &nid, "--yes"], &[])
            .status
            .code(),
        Some(0)
    );

    // Install CLI into temp bin dir
    let bin_dir = out_dir.path().join("bin");
    let inst = run_ks(
        root.path(),
        &["--json", "install-cli", "--bin-dir", bin_dir.to_str().unwrap(), "--target", bin_path().to_str().unwrap()],
        &[],
    );
    assert_eq!(inst.status.code(), Some(0));
    assert!(bin_dir.join("ks").exists());
}
