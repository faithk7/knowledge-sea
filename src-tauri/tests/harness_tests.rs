mod common;

use axum::{extract::State, http::HeaderMap, routing::post, Json, Router};
use knowledge_sea_lib::domain::{Note, NoteKind, NoteReply, NoteStatus, ReplyAuthor};
use knowledge_sea_lib::harness::deepseek::{
    build_dsh_patch_yaml, resolve_dsh_candidates_with, select_healthy_dsh_candidates,
    DeepSeekHarnessAdapter, DshEventParser,
};
use knowledge_sea_lib::harness::mcp::{call_mcp_tool, parse_rpc_payload, repo_name_from_url};
use knowledge_sea_lib::harness::profiles::{resolve_profile, BackendConfig, ProfileKind};
use knowledge_sea_lib::harness::{HarnessProfile, HarnessRequest, HarnessRunner};
use knowledge_sea_lib::qa::build_question_context;
use knowledge_sea_lib::rewrite::build_rewrite_context;
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, OnceLock};
use tokio_util::sync::CancellationToken;

fn env_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn write_profiles(root: &std::path::Path) {
    let source = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("repo")
        .join("config/profiles.yml");
    std::fs::create_dir_all(root.join("config")).expect("mkdir");
    std::fs::copy(source, root.join("config/profiles.yml")).expect("copy profiles");
}

fn noop_log() -> knowledge_sea_lib::harness::LogCallback {
    Arc::new(|_, _| {})
}

fn request(profile: HarnessProfile, cancellation: CancellationToken) -> HarnessRequest {
    HarnessRequest {
        job_id: "job-test".into(),
        job_type: "answer_question".into(),
        profile,
        system_prompt: "system".into(),
        user_prompt: "user".into(),
        article_title: None,
        repos: vec![],
        working_dir: None,
        draft_store: None,
        workspace_root: None,
        cancellation,
        on_log: noop_log(),
        on_activity: None,
    }
}

#[tokio::test]
async fn resumes_truncated_section_after_retry_and_lost_session() {
    use knowledge_sea_lib::store::{db::open_database, queue::QueueStore};
    let _guard = env_lock().lock().await;
    let root = tempfile::tempdir().unwrap();
    write_profiles(root.path());
    let mut profile = resolve_profile(
        root.path(),
        Some("deep-research-default"),
        ProfileKind::GenerateArticle,
    )
    .unwrap();
    let BackendConfig::Dsh { binary, .. } = &mut profile.backend else {
        panic!("expected dsh")
    };
    *binary = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../tests/fixtures/dsh-continuation.cjs"
    )
    .into();
    let db = open_database(":memory:").unwrap();
    let queue = QueueStore::new(db.clone());
    let (job, _) = queue
        .enqueue_job(
            "generate_article",
            &json!({}),
            &profile.id,
            None,
            None,
            None,
            None,
        )
        .unwrap();
    queue.claim_next("worker", None).unwrap().unwrap();
    let mut req = request(profile, CancellationToken::new());
    req.job_id = job.id.clone();
    req.job_type = job.job_type;
    req.working_dir = Some(root.path().into());
    req.workspace_root = req.working_dir.clone();
    req.draft_store = Some((queue.clone(), "worker".into(), None));
    let err = DeepSeekHarnessAdapter.run(&req).await.unwrap_err();
    assert!(err.to_string().contains("续写未衔接"), "{err}");
    queue.finish_failed(&job.id, "worker", "failed").unwrap();
    queue.retry_job(&job.id, None, None).unwrap();
    queue.claim_next("worker", None).unwrap().unwrap();
    let result = DeepSeekHarnessAdapter.run(&req).await.unwrap();
    assert_eq!(
        result.output_text,
        "---\nslug: test\n---\n\n## 已完成\n\n保留\n\n## 中断\n\n完整\n\n## 参考来源\n\n- 资料"
    );
    assert!(queue.complete_job(&job.id, "worker", &json!({})).unwrap());

    let (checkpoint_job, _) = queue
        .enqueue_job("rewrite_article", &json!({}), &req.profile.id, None, None, None, None)
        .unwrap();
    queue.claim_next("worker", None).unwrap().unwrap();
    queue
        .save_repair_source(
            &checkpoint_job.id,
            "worker",
            "checkpoint-fingerprint",
            r#"{"markdown":"draft","newTerms":[]}"#,
        )
        .unwrap();
    queue
        .save_repair_source(&checkpoint_job.id, "stale-owner", "checkpoint-fingerprint", "wrong")
        .unwrap();
    let checkpoint = queue
        .article_draft(&checkpoint_job.id, "checkpoint-fingerprint")
        .unwrap()
        .expect("upserted checkpoint without prior draft");
    assert_eq!(
        checkpoint.repair_source.as_deref(),
        Some(r#"{"markdown":"draft","newTerms":[]}"#)
    );
    assert!(queue.complete_job(&checkpoint_job.id, "worker", &json!({})).unwrap());
    let count: i64 = db
        .lock()
        .unwrap()
        .query_row("SELECT count(*) FROM article_drafts", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 0);
}

#[tokio::test]
async fn persists_cleared_stale_session_before_next_failure() {
    use knowledge_sea_lib::store::{db::open_database, queue::{ArticleDraft, QueueStore}};
    let _guard = env_lock().lock().await;
    let root = tempfile::tempdir().unwrap();
    write_profiles(root.path());
    let mut profile = resolve_profile(root.path(), Some("deep-research-default"), ProfileKind::GenerateArticle).unwrap();
    let BackendConfig::Dsh { binary, .. } = &mut profile.backend else { panic!("expected dsh") };
    *binary = concat!(env!("CARGO_MANIFEST_DIR"), "/../tests/fixtures/dsh-stale-session.cjs").into();
    let db = open_database(":memory:").unwrap();
    let queue = QueueStore::new(db);
    let (job, _) = queue.enqueue_job("generate_article", &json!({}), &profile.id, None, None, None, None).unwrap();
    queue.claim_next("worker", None).unwrap().unwrap();
    let fingerprint = "stable-fingerprint";
    queue.save_article_draft(&job.id, "worker", fingerprint, &ArticleDraft {
        repair_source: None,
        session_id: "dead".into(),
        markdown: "## 中断\n\n截断".into(),
        max_tokens: 32768,
    }).unwrap();
    let mut req = request(profile, CancellationToken::new());
    req.job_id = job.id.clone();
    req.job_type = job.job_type.clone();
    req.working_dir = Some(root.path().into());
    req.workspace_root = Some(root.path().into());
    req.draft_store = Some((queue.clone(), "worker".into(), Some(fingerprint.into())));
    let err = DeepSeekHarnessAdapter.run(&req).await.unwrap_err();
    assert!(err.to_string().contains("dsh 退出码 1"), "{err}");
    assert!(root.path().join(".data/research").join(&job.id).join(format!("ks-dsh-{fingerprint}")).join("fresh").exists());
    assert_eq!(queue.article_draft(&job.id, fingerprint).unwrap().unwrap().session_id, "");
}

#[test]
fn dsh_patch_yaml_matches_generate_rewrite_and_answer_modes() {
    let root = tempfile::tempdir().expect("tempdir");
    write_profiles(root.path());
    let profile = resolve_profile(
        root.path(),
        Some("deep-research-default"),
        ProfileKind::GenerateArticle,
    )
    .expect("profile");
    let parse_entries = |yaml: &str| {
        serde_yaml::from_str::<serde_yaml::Value>(yaml)
            .ok()
            .and_then(|v| serde_json::to_value(v).ok())
            .expect("json entries")
            .as_array()
            .expect("entries array")
            .clone()
    };
    for job_type in ["generate_article", "rewrite_article"] {
        let yaml = build_dsh_patch_yaml(
            &profile.backend,
            &profile.model,
            true,
            Some(job_type),
            root.path(),
        )
        .expect("yaml");
        let entries = parse_entries(&yaml);
        assert!(entries
            .iter()
            .any(|e| e.get("id") == Some(&json!("credentials"))));
        let agent = entries
            .iter()
            .find(|e| e.get("id") == Some(&json!("agent-default-model")))
            .expect("agent entry");
        assert_eq!(agent["config"]["model"], json!(profile.model.clone()));
        let llm = entries
            .iter()
            .find(|e| e.get("id") == Some(&json!("llm-pi-ai")))
            .expect("llm entry");
        let provider = llm["config"]["providers"]
            .as_object()
            .expect("providers")
            .keys()
            .next()
            .expect("provider")
            .clone();
        assert_eq!(
            llm["config"]["providers"][&provider]["reasoning"],
            json!("max")
        );
        let retry = &llm["config"]["providers"][provider]["retryPolicy"];
        assert_eq!(retry["maxRetries"], json!(3));
        let codes = retry["retryableCodes"].as_array().unwrap();
        assert!(!codes.contains(&json!("RATE_LIMIT")));
        assert!(codes.contains(&json!("MALFORMED_RESPONSE")));
        let search = entries.iter().find(|e| e["id"] == "tool-fs-search").unwrap();
        assert_eq!(search["config"]["sampleOverCapGlobResults"], json!(false));
        let skill = entries
            .iter()
            .find(|e| e.get("id") == Some(&json!("skill-filesystem")))
            .expect("skill entry");
        assert_eq!(skill["config"]["includeDefaultRoots"], json!(false));
        assert!(skill["config"]["customSkillDirs"][0]
            .as_str()
            .expect("skill dir")
            .ends_with("config/dsh-skills"));
        let subagent = entries
            .iter()
            .find(|e| e.get("id") == Some(&json!("subagent")))
            .expect("subagent entry");
        assert_eq!(subagent["config"]["maxDepth"], json!(1));
        assert_eq!(subagent["config"]["maxActiveSubagents"], json!(3));
        let workflow_ptc = entries
            .iter()
            .find(|e| e.get("id") == Some(&json!("workflow-ptc")))
            .expect("workflow-ptc entry");
        assert_eq!(workflow_ptc["config"]["maxConcurrentAgents"], json!(3));
        assert_eq!(workflow_ptc["config"]["maxTotalAgents"], json!(30));
        let web = entries.iter().find(|e| e["id"] == "tool-web").unwrap();
        assert_eq!(web["config"]["searchMaxQueries"], json!(30));
        assert_eq!(web["config"]["searchMaxResults"], json!(30));
        assert_eq!(web["config"]["fetchMaxOutputChars"], json!(400000));
        let workflow = entries
            .iter()
            .find(|e| e.get("id") == Some(&json!("tool-workflow")))
            .expect("tool-workflow entry");
        assert_eq!(workflow["config"]["enableRunInBackground"], json!(false));
    }

    let answer_yaml = build_dsh_patch_yaml(
        &profile.backend,
        &profile.model,
        false,
        Some("answer_question"),
        root.path(),
    )
    .expect("answer yaml");
    assert!(!answer_yaml.contains("skill-filesystem"));
    assert!(!answer_yaml.contains("reasoning: max"));
    let answer_entries = parse_entries(&answer_yaml);
    for id in ["tool-workflow", "tool-subagent", "tool-subagent-fork"] {
        let entry = answer_entries
            .iter()
            .find(|e| e.get("id") == Some(&json!(id)))
            .unwrap_or_else(|| panic!("missing {id}"));
        assert_eq!(entry["disabled"], json!(true));
    }

    let repair_yaml = build_dsh_patch_yaml(
        &profile.backend,
        &profile.model,
        true,
        Some("repair_diagrams"),
        root.path(),
    )
    .expect("repair yaml");
    let repair_entries = parse_entries(&repair_yaml);
    let repair_llm = repair_entries
        .iter()
        .find(|e| e.get("id") == Some(&json!("llm-pi-ai")))
        .expect("repair llm entry");
    let repair_provider = repair_llm["config"]["providers"]
        .as_object()
        .unwrap()
        .keys()
        .next()
        .unwrap()
        .clone();
    assert_eq!(
        repair_llm["config"]["providers"][&repair_provider]["reasoning"],
        json!("high")
    );
    assert_eq!(
        repair_llm["config"]["providers"][&repair_provider]["models"][0]["maxTokens"],
        json!(65536)
    );
    for id in ["tool-workflow", "tool-subagent", "tool-subagent-fork"] {
        let entry = repair_entries
            .iter()
            .find(|e| e.get("id") == Some(&json!(id)))
            .unwrap_or_else(|| panic!("missing repair {id}"));
        assert_eq!(entry["disabled"], json!(true));
    }

    let publish_yaml = build_dsh_patch_yaml(
        &profile.backend,
        &profile.model,
        true,
        Some("publish_baidu_ku"),
        root.path(),
    )
    .expect("publish yaml");
    let publish_entries = parse_entries(&publish_yaml);
    let publish_skill = publish_entries
        .iter()
        .find(|e| e.get("id") == Some(&json!("skill-filesystem")))
        .expect("publish skill-filesystem");
    assert!(publish_skill["config"]["customSkillDirs"][0]
        .as_str()
        .expect("skill dir")
        .ends_with("config/dsh-skills"));
    for id in ["tool-workflow", "tool-subagent", "tool-subagent-fork"] {
        let entry = publish_entries
            .iter()
            .find(|e| e.get("id") == Some(&json!(id)))
            .unwrap_or_else(|| panic!("missing publish {id}"));
        assert_eq!(entry["disabled"], json!(true));
    }
}

#[test]
fn profile_serializes_camel_case_for_api_consumers() {
    let root = tempfile::tempdir().expect("tempdir");
    write_profiles(root.path());
    let profile = resolve_profile(
        root.path(),
        Some("deep-research-default"),
        ProfileKind::GenerateArticle,
    )
    .expect("profile");
    let json = serde_json::to_value(&profile).expect("serialize");
    assert_eq!(json["timeoutSec"], json!(10800));
    assert_eq!(json["idleTimeoutSec"], json!(900));
    assert_eq!(json["contextBudgetChars"], json!(240000));
    assert_eq!(json["backend"]["type"], json!("dsh"));
    assert_eq!(json["backend"]["dshProfile"], json!("headless"));
    assert_eq!(json["backend"]["approvalPolicy"], json!("never"));
    assert_eq!(json["backend"]["articleWorkspaceWrite"], json!(true));
    assert_eq!(json["backend"]["permissionMode"], json!("read-only"));
    assert_eq!(json["backend"]["useDshCredentials"], json!(true));
    assert_eq!(json["tools"]["webSearch"]["enabled"], json!(true));
    assert_eq!(json["tools"]["readUrl"]["enabled"], json!(true));
    assert_eq!(json["tools"]["mcpServers"][0]["name"], json!("deepwiki"));
    assert_eq!(
        json["defaults"]["outputFormat"],
        json!("knowledge-sea-article-v1")
    );
}

#[test]
fn dsh_ndjson_parser_tracks_tools_progress_and_final() {
    let mut parser = DshEventParser::default();
    assert_eq!(
        parser.parse_line(r#"{"type":"session"}"#)[0].1,
        "DSH：会话已启动"
    );
    assert!(
        parser.parse_line(r#"{"type":"status","phase":"step_start","step":2}"#)[0]
            .1
            .contains("步骤 2")
    );
    assert_eq!(
        parser.parse_line(r#"{"type":"tool_call","callId":"c1","tool":"read_file"}"#)[0].1,
        "DSH：调用工具 read_file"
    );
    assert_eq!(
        parser.parse_line(r#"{"type":"tool_result","callId":"c1","status":"success"}"#)[0].1,
        "DSH：工具 read_file 完成"
    );
    assert!(parser
        .parse_line(r#"{"type":"tool_result","callId":"unknown","status":"error"}"#)
        .is_empty());
    let ordinary = parser.parse_line(r#"{"type":"text","text":"普通正文片段"}"#);
    assert!(ordinary.is_empty());
    assert!(parser.last_progress);
    assert_eq!(
        parser.parse_line(r#"{"type":"text","text":"研究进度：核对源码\n细节"}"#)[0].1,
        "研究进度：核对源码"
    );
    parser.parse_line(r#"{"type":"final","text":" 最终正文 "}"#);
    assert_eq!(parser.output_text, "最终正文");
}

#[test]
fn dsh_ndjson_parser_summarizes_dynamic_workflow_and_subagent_events() {
    let mut parser = DshEventParser::default();
    let event = |value: Value| value.to_string();

    let workflow_call = event(json!({
        "type":"tool_call",
        "callId":"w1",
        "tool":"workflow",
        "input":{
            "script":"SECRET-SCRIPT",
            "meta":{
                "name":"repo-deep-dive\n内部",
                "description":"不会进入单行日志的长描述",
                "phases":[
                    {"title":"架构侦察\n源码"},
                    {"title":"证据综合"},
                    {"title":"   "}
                ]
            }
        }
    }));
    assert_eq!(
        parser.parse_line(&workflow_call)[0].1,
        "DSH：启动动态工作流「repo-deep-dive 内部」（阶段：架构侦察 源码 → 证据综合）"
    );
    let summary = "workflow \"repo-deep-dive\" completed (3 agents).\nReturn value:\n{}";
    let workflow_result = event(json!({
        "type":"tool_result",
        "callId":"w1",
        "status":"completed",
        "result":summary
    }));
    assert_eq!(
        parser.parse_line(&workflow_result)[0].1,
        "DSH：动态工作流完成（子代理数：3）"
    );

    assert_eq!(
        parser.parse_line(&event(json!({
            "type":"tool_call",
            "callId":"w-name-only",
            "tool":"workflow",
            "input":{"meta":{"name":"source-walkthrough","description":"desc"}}
        })))[0].1,
        "DSH：启动动态工作流「source-walkthrough」"
    );
    assert_eq!(
        parser.parse_line(&event(json!({
            "type":"tool_result",
            "callId":"w-name-only",
            "status":"completed",
            "result":{"kind":"foreground","runId":"r1","agentsStarted":4,"result":{}}
        })))[0].1,
        "DSH：动态工作流完成（子代理数：4）"
    );

    parser.parse_line(&event(json!({
        "type":"tool_call",
        "callId":"w-json",
        "tool":"workflow",
        "input":{"meta":{"name":"compare-repos","description":"desc"}}
    })));
    assert_eq!(
        parser.parse_line(&event(json!({
            "type":"tool_result",
            "callId":"w-json",
            "status":"completed",
            "result":"{\"kind\":\"foreground\",\"agentsStarted\":5,\"result\":{}}"
        })))[0].1,
        "DSH：动态工作流完成（子代理数：5）"
    );

    parser.parse_line(&event(json!({
        "type":"tool_call",
        "callId":"w-plain",
        "tool":"workflow",
        "input":{"meta":{"name":"single-phase","description":"desc"}}
    })));
    assert_eq!(
        parser.parse_line(&event(json!({
            "type":"tool_result",
            "callId":"w-plain",
            "status":"completed",
            "result":"workflow \"single-phase\" completed.\nReturn value:\n{}"
        })))[0].1,
        "DSH：工具 workflow 完成"
    );

    assert_eq!(
        parser.parse_line(&event(json!({
            "type":"tool_call",
            "callId":"w-anon",
            "tool":"workflow",
            "input":{"script":"SECRET-SCRIPT","meta":{"description":"desc"}}
        })))[0].1,
        "DSH：调用工具 workflow"
    );
    let error_log = parser.parse_line(&event(json!({
        "type":"tool_result",
        "callId":"w-anon",
        "status":"error",
        "result":"SECRET-ERROR-PAYLOAD"
    })))[0].1.clone();
    assert_eq!(error_log, "DSH：工具 workflow 失败");
    assert!(!error_log.contains("SECRET"));

    let oversized = parser.parse_line(&event(json!({
        "type":"tool_call",
        "callId":"w-long",
        "tool":"workflow",
        "input":{"meta":{
            "name":format!("{}\n后缀", "仓".repeat(65)),
            "description":"desc",
            "phases":[{"title":"深".repeat(30)}]
        }}
    })))[0].1.clone();
    assert_eq!(
        oversized,
        format!(
            "DSH：启动动态工作流「{}」（阶段：{}）",
            "仓".repeat(60),
            "深".repeat(24)
        )
    );
    assert!(!oversized.contains('\n'));

    let subagent_log = parser.parse_line(&event(json!({
        "type":"tool_call",
        "callId":"s1",
        "tool":"subagent",
        "input":{"description":"分析 并发\n协议","prompt":"SECRET-PROMPT"}
    })))[0].1.clone();
    assert_eq!(subagent_log, "DSH：委派子代理（分析 并发 协议）");
    assert!(!subagent_log.contains("SECRET"));
    assert_eq!(
        parser.parse_line(&event(json!({
            "type":"tool_call",
            "callId":"s2",
            "tool":"subagent_fork",
            "input":{"label":"审查证据一致性","prompt":"SECRET-PROMPT"}
        })))[0].1,
        "DSH：委派子代理（审查证据一致性）"
    );
    assert_eq!(
        parser.parse_line(&event(json!({
            "type":"tool_call",
            "callId":"s3",
            "tool":"subagent",
            "input":{"name":"repo-scout","description":"描述","label":"标签","prompt":"SECRET-PROMPT"}
        })))[0].1,
        "DSH：委派子代理（repo-scout）"
    );
    assert_eq!(
        parser.parse_line(&event(json!({
            "type":"tool_call",
            "callId":"s4",
            "tool":"subagent",
            "input":{"prompt":"SECRET-PROMPT"}
        })))[0].1,
        "DSH：调用工具 subagent"
    );
}

#[tokio::test]
async fn concurrent_dsh_invocations_use_distinct_patch_files_and_delete_them() {
    let _guard = env_lock().lock().await;
    let root = tempfile::tempdir().expect("tempdir");
    write_profiles(root.path());
    let patch_log = root.path().join("patches.txt");
    let script = root.path().join("fake-dsh");
    std::fs::write(
        &script,
        format!(
            r#"#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--patch" ]; then echo "$2" >> {}; shift 2; else shift; fi
done
cat >/dev/null
printf '%s
' '{{"type":"final","text":"ok"}}'
"#,
            patch_log.display()
        ),
    )
    .expect("script");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    }
    std::env::set_var("KNOWLEDGE_SEA_DSH", &script);
    let profile = resolve_profile(
        root.path(),
        Some("deep-research-default"),
        ProfileKind::GenerateArticle,
    )
    .expect("profile");
    let adapter = DeepSeekHarnessAdapter;
    let mut req1 = request(profile.clone(), CancellationToken::new());
    req1.job_id = "job-one".into();
    req1.job_type = "generate_article".into();
    req1.workspace_root = Some(root.path().to_path_buf());
    let mut req2 = request(profile, CancellationToken::new());
    req2.job_id = "job-two".into();
    req2.job_type = "generate_article".into();
    req2.workspace_root = Some(root.path().to_path_buf());
    let (first, second) = tokio::join!(adapter.run(&req1), adapter.run(&req2));
    first.expect("first");
    second.expect("second");
    let patches = std::fs::read_to_string(&patch_log)
        .expect("patch log")
        .lines()
        .map(str::to_string)
        .collect::<Vec<_>>();
    assert_eq!(patches.len(), 2);
    assert_ne!(patches[0], patches[1]);
    assert!(
        patches
            .iter()
            .all(|path| !std::path::Path::new(path).exists()),
        "patch files must be removed"
    );
    std::env::remove_var("KNOWLEDGE_SEA_DSH");
}

#[test]
fn article_prompt_contains_visualization_and_code_requirements() {
    let taxonomy = knowledge_sea_lib::domain::Taxonomy::default();
    let article = knowledge_sea_lib::harness::prompts::article_system_prompt(&taxonomy);
    assert!(article.contains("Mermaid"));
    for marker in [
        "==关键结论==",
        "::principle[",
        "::warning[",
        "::success[",
        "UML 类图",
        "mindmap",
        "timeline",
    ] {
        assert!(article.contains(marker));
    }
    assert!(article.contains("为表中每个核心组件写一个小节"));
    assert!(article.contains("该组件的 Mermaid 图和 1–2 段已核验的源码片段"));
    assert!(article.contains("把复现思路融入每个组件和关键机制的讲解，不单列复刻章节"));
    assert!(article.contains("单张图节点 ≤ 8 个"));
    assert!(article.contains("优先 `flowchart TD`（纵向）"));
    assert!(article.contains("节点文案 ≤ 12 个汉字"));
    assert!(article.contains("分支标签 ≤ 6 个字"));
    assert!(article.contains("同一个判断节点不要挂 5 个以上分支"));
    assert!(article.contains("状态矩阵表"));
    assert!(article.contains("材料未说明"));
    assert!(article.contains("deep-research-sources"));
    assert!(article.contains("dynamic-research-workflow"));
    assert!(article.contains("允许并鼓励你按 dynamic-research-workflow 技能动态调用 `workflow` 或 `subagent`"));
    assert!(article.contains("任务分级矩阵"));
    assert!(article.contains("单一写作者不变量"));
    assert!(article.contains("新文章的文末 `## 参考来源` 仅包含以下两组"));
    assert!(article.contains("不要为文末参考来源逐个查找或罗列目标仓库"));
    assert!(!article.contains("### 目标仓库与核心源码"));
    assert!(article.contains("相关高星 GitHub 仓库"));
    assert!(article.contains("相关深度文章与官方资料"));
    assert!(article.contains("必须严格从上述已有清单的 ID 中精确选择"));
    assert!(article.contains("tags（2–5 个）按三级优先级生成并遵守强规范"));
    assert!(article.contains("优先复用已有标签清单 ID"));
    assert!(article.contains("其次直接复用已提供的 GitHub 仓库 Topics"));
    assert!(article.contains("postmessage-rpc"));
    assert!(article.contains("iframe-sandbox"));
    assert!(article.contains("event-sourcing"));
    assert!(article.contains("严禁使用泛词"));
    assert!(article.contains("代码片段"));
    assert!(article.contains("机制：名称"));
    let ku_publish = knowledge_sea_lib::harness::prompts::ku_publish_system_prompt_with_root(None);
    assert!(ku_publish.contains("ku-md-upload"));
    assert!(ku_publish.contains("mermaid-diagram-specialist"));
    assert!(ku_publish.contains("classDiagram"));
    assert!(ku_publish.contains("sequenceDiagram"));
    assert!(ku_publish.contains("stateDiagram-v2"));
    assert!(ku_publish.contains("erDiagram"));
    assert!(ku_publish.contains("flowchart TD"));
    let rewrite = knowledge_sea_lib::harness::prompts::rewrite_system_prompt(&taxonomy);
    for marker in [
        "解释性注释一律使用简体中文",
        "JSON 等不支持注释",
        "UML 组件图",
        "UML 类图",
        "跨组件交互必须用 UML 时序图",
        "每种主要用法",
        "每个组件和每个子系统",
        "设计理念",
        "带预期结果的边界测试",
    ] {
        assert!(
            article.contains(marker) && rewrite.contains(marker),
            "{marker}"
        );
    }
    assert!(rewrite.contains("局部改写只在涉及的范围内"));
    assert!(rewrite.contains("改写专用规则"));
    assert!(rewrite.contains("dynamic-research-workflow"));
    assert!(rewrite.contains("严格保留原文章的 slug"));
    assert!(rewrite.contains("单张图节点 ≤ 8 个"));
    assert!(rewrite.contains("相关高星 GitHub 仓库"));
    assert!(rewrite.contains("文末「## 参考来源」按改写专用的三分组检查与完善"));
    assert!(rewrite.contains("### 目标仓库与核心源码"));
    let answer = knowledge_sea_lib::harness::prompts::answer_system_prompt();
    assert!(!answer.contains("dynamic-research-workflow"));
    assert!(!answer.contains("workflow"));
}

#[test]
fn github_repo_parser_is_strict() {
    for (url, expected) in [
        ("github.com/org/repo.git/", "org/repo"),
        ("https://github.com/org/repo/tree/main", "org/repo"),
        ("http://github.com/Owner/Repo/", "owner/repo"),
        ("https://www.github.com/OWNER/repo.git", "owner/repo"),
        ("www.github.com/owner/repo/blob/main/README.md?x=1#readme", "owner/repo"),
    ] {
        assert_eq!(repo_name_from_url(url), Some(expected.into()), "{url}");
    }
    assert_eq!(repo_name_from_url("https://github.com/org"), None);
    assert_eq!(repo_name_from_url("https://github.com.evil/org/repo"), None);
    assert_eq!(repo_name_from_url("https://user@github.com/org/repo"), None);
    assert_eq!(repo_name_from_url("https://github.com:444/org/repo"), None);
}

#[test]
fn sse_and_direct_mcp_payloads_are_parsed() {
    let direct = r#"{"jsonrpc":"2.0","id":7,"result":{"ok":true}}"#;
    assert_eq!(
        parse_rpc_payload(direct, "application/json", 7).expect("direct")["result"]["ok"],
        json!(true)
    );
    let sse = "event: noise\ndata: not-json\n\ndata: {\"jsonrpc\":\"2.0\",\"id\":8,\ndata:  \"result\":{\"ok\":true}}\n\n";
    assert_eq!(
        parse_rpc_payload(sse, "text/event-stream", 8).expect("sse")["result"]["ok"],
        json!(true)
    );
    assert!(parse_rpc_payload("data: nope\n\n", "text/event-stream", 8).is_err());
}

#[derive(Clone, Default)]
struct McpState {
    sessions: Arc<Mutex<Vec<Option<String>>>>,
}
async fn mcp_handler(
    State(state): State<McpState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    state.sessions.lock().expect("sessions").push(
        headers
            .get("mcp-session-id")
            .map(|v| v.to_str().expect("header").to_string()),
    );
    let id = body.get("id").cloned().unwrap_or(Value::Null);
    let result = if body.get("method") == Some(&json!("tools/call")) {
        json!({"content":[{"type":"text","text":"仓库"}],"structuredContent":{"result":"仓库上下文"}})
    } else {
        json!({"ok":true})
    };
    Json(json!({"jsonrpc":"2.0","id":id,"result":result}))
}

#[tokio::test]
async fn mcp_client_extracts_text_and_resends_session_id() {
    let state = McpState::default();
    let sessions = state.sessions.clone();
    let app = Router::new()
        .route("/mcp", post(mcp_handler))
        .with_state(state)
        .layer(axum::middleware::map_response(
            |mut response: axum::response::Response| async move {
                response
                    .headers_mut()
                    .insert("mcp-session-id", "session-1".parse().expect("header"));
                response
            },
        ));
    let listener = tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        axum::serve(listener, app).await.expect("serve");
    });
    let text = call_mcp_tool(
        &format!("http://{addr}/mcp"),
        "ask_wiki_question",
        json!({"repoName":"o/r","question":"q"}),
        &CancellationToken::new(),
    )
    .await
    .expect("mcp text");
    assert_eq!(text, "仓库上下文");
    let sessions = sessions.lock().expect("sessions");
    assert_eq!(sessions.len(), 3);
    assert_eq!(sessions[2].as_deref(), Some("session-1"));
}

#[derive(Clone, Default)]
struct HttpState {
    auth: Arc<Mutex<Vec<String>>>,
}
async fn chat_handler(
    State(state): State<HttpState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> (axum::http::StatusCode, Json<Value>) {
    state.auth.lock().expect("auth").push(
        headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string(),
    );
    if body.get("model") == Some(&json!("bad-model")) {
        return (
            axum::http::StatusCode::UNAUTHORIZED,
            Json(json!({"error":"bad key"})),
        );
    }
    (
        axum::http::StatusCode::OK,
        Json(json!({
            "choices":[{"message":{"content":[{"type":"text","text":"第一段"},{"type":"text","text":"第二段"}]}}],
            "extra":{"citations":[{"url":"https://example.com/a","title":"例子"}]},
            "usage":{"prompt_tokens":3,"completion_tokens":4}
        })),
    )
}

fn http_profile(endpoint: String, model: &str) -> HarnessProfile {
    HarnessProfile {
        id: "test".into(),
        adapter: "deepseek-harness".into(),
        backend: BackendConfig::OpenAiCompatible {
            id: "local".into(),
            base_url: endpoint,
            api_key_env: "KS_TEST_API_KEY".into(),
        },
        model: model.into(),
        timeout_sec: 10,
        idle_timeout_sec: None,
        thinking: false,
        context_budget_chars: 1000,
        tools: knowledge_sea_lib::harness::profiles::HarnessTools {
            web_search: knowledge_sea_lib::harness::profiles::WebSearchTool {
                enabled: false,
                provider: "deepseek".into(),
            },
            read_url: knowledge_sea_lib::harness::profiles::ReadUrlTool { enabled: false },
            mcp_servers: vec![],
        },
        defaults: knowledge_sea_lib::harness::profiles::HarnessDefaults {
            language: "zh".into(),
            output_format: "test".into(),
        },
    }
}

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn http_adapter_joins_endpoint_authenticates_parses_parts_and_classifies_errors() {
    let _guard = env_lock().lock().await;
    std::env::set_var("KS_TEST_API_KEY", "secret-key");
    let state = HttpState::default();
    let auth = state.auth.clone();
    let app = Router::new()
        .route("/v1/chat/completions", post(chat_handler))
        .route(
            "/wiki",
            post(|| async { axum::http::StatusCode::TOO_MANY_REQUESTS }),
        )
        .route(
            "/limited/chat/completions",
            post(|| async {
                (
                    axum::http::StatusCode::TOO_MANY_REQUESTS,
                    [("retry-after", "75")],
                    "busy",
                )
            }),
        )
        .with_state(state);
    let listener = tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        axum::serve(listener, app).await.expect("serve");
    });
    let adapter = DeepSeekHarnessAdapter;

    let mut profile = http_profile(format!("http://{addr}/v1"), "good-model");
    profile
        .tools
        .mcp_servers
        .push(knowledge_sea_lib::harness::profiles::McpServerConfig {
            enabled: true,
            name: "deepwiki".into(),
            url: format!("http://{addr}/wiki"),
        });
    let mut req = request(profile, CancellationToken::new());
    req.repos = vec!["https://github.com/org/repo".into()];
    let result = adapter.run(&req).await.expect("http result");
    assert_eq!(result.output_text, "第一段\n第二段");
    assert_eq!(
        result.citations[0].url.as_deref(),
        Some("https://example.com/a")
    );
    assert_eq!(auth.lock().expect("auth")[0], "Bearer secret-key");

    let profile = http_profile(format!("http://{addr}/limited"), "busy-model");
    let req = request(profile, CancellationToken::new());
    let error = adapter.run(&req).await.unwrap_err();
    assert_eq!(error.rate_limit.unwrap().retry_after_ms, Some(75000));

    let profile = http_profile(format!("http://{addr}/v1"), "bad-model");
    let req = request(profile, CancellationToken::new());
    let error = adapter.run(&req).await.expect_err("must fail");
    assert!(!error.retryable);
    std::env::remove_var("KS_TEST_API_KEY");
}

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn harness_command_cancellation_kills_process_group() {
    let _guard = env_lock().lock().await;
    let root = tempfile::tempdir().expect("tempdir");
    write_profiles(root.path());
    let profile = resolve_profile(
        root.path(),
        Some("repo-qa-default"),
        ProfileKind::AnswerQuestion,
    )
    .expect("profile");
    let pid_file = root.path().join("child.pid");
    let command = format!("sh -c 'sleep 30 & echo $! > {}; wait'", pid_file.display());
    std::env::set_var("DEEPSEEK_HARNESS_COMMAND", command);
    let token = CancellationToken::new();
    let req = request(profile, token.clone());
    let adapter = DeepSeekHarnessAdapter;
    let runner = adapter.run(&req);
    let canceller = async {
        for _ in 0..100 {
            if pid_file.exists() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        token.cancel();
    };
    let (result, ()) = tokio::join!(runner, canceller);
    assert!(result
        .expect_err("cancelled")
        .message
        .contains("取消或超时"));
    let pid: i32 = std::fs::read_to_string(&pid_file)
        .expect("pid")
        .trim()
        .parse()
        .expect("pid number");
    let mut alive = true;
    for _ in 0..100 {
        alive = unsafe { libc::kill(pid, 0) } == 0;
        if !alive {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(
        !alive,
        "grandchild sleep should be terminated with the process group"
    );
    std::env::remove_var("DEEPSEEK_HARNESS_COMMAND");
}

fn note(id: &str, body: &str) -> Note {
    Note {
        id: id.into(),
        slug: "s".into(),
        kind: NoteKind::Question,
        status: NoteStatus::Open,
        block_id: None,
        quote_exact: Some("第二段正文".into()),
        quote_prefix: None,
        quote_suffix: None,
        quote_raw: None,
        snippet_kind: None,
        snippet_language: None,
        block_index: None,
        anchor_section: None,
        anchor_article_updated_at: None,
        body: body.into(),
        created_at: String::new(),
        updated_at: String::new(),
    }
}

#[test]
fn qa_context_never_truncates_question_or_thread() {
    let article = common::article(
        "s",
        &format!(
            "## 章节\n\n第二段正文。\n\n{}",
            "很长的文章正文。".repeat(200)
        ),
    );
    let n = note("n1", "这是非常长但必须完整保留的用户问题");
    let replies = vec![NoteReply {
        id: "r1".into(),
        note_id: "n1".into(),
        author: ReplyAuthor::Assistant,
        body: "必须完整保留的已有回答".into(),
        sources_json: None,
        job_id: None,
        created_at: String::new(),
    }];
    let context = build_question_context(&article, &n, &replies, 180);
    assert!(context.contains("必须完整保留的用户问题"));
    assert!(context.contains("必须完整保留的已有回答"));
    assert!(context.contains("锚定片段"));
    assert!(context.contains("……（已裁剪）"));
}

#[test]
fn rewrite_context_groups_by_section_and_can_omit_replies() {
    let article = common::article(
        "s",
        &format!(
            "## 第一节\n\n第二段正文。\n\n## 第二节\n\n别的内容。\n{}",
            "补充正文。".repeat(3000)
        ),
    );
    let mut n = note("n1", "笔记正文");
    n.kind = NoteKind::Note;
    let replies = vec![NoteReply {
        id: "r1".into(),
        note_id: "n1".into(),
        author: ReplyAuthor::Assistant,
        body: "不应出现的回复".into(),
        sources_json: None,
        job_id: None,
        created_at: String::new(),
    }];
    let instruction = "完整保留".repeat(1000);
    let context = build_rewrite_context(
        &article,
        &instruction,
        &[n],
        &replies,
        instruction.len() + 500,
        false,
        Some(false),
    );
    assert!(context.contains(&instruction));
    assert!(context.contains("## 第一节"), "{context}");
    assert!(!context.contains("不应出现的回复"));
    assert!(context.contains("……（已裁剪）"));
    assert!(context.contains("# 基础改写指引（始终遵守）"));
    assert!(context.ends_with(knowledge_sea_lib::rewrite::DEFAULT_REWRITE_INSTRUCTION));
}

#[cfg(unix)]
fn write_executable_script(path: &std::path::Path, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::write(path, body).expect("write script");
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).expect("chmod script");
}

#[tokio::test]
async fn missing_explicit_dsh_binary_fails_fast_and_is_permanent() {
    let _guard = env_lock().lock().await;
    let root = tempfile::tempdir().unwrap();
    write_profiles(root.path());
    let missing = root.path().join("does-not-exist-dsh");
    let mut profile = resolve_profile(
        root.path(),
        Some("repo-qa-default"),
        ProfileKind::AnswerQuestion,
    )
    .expect("profile");
    let BackendConfig::Dsh { binary, .. } = &mut profile.backend else {
        panic!("expected dsh backend");
    };
    *binary = missing.to_string_lossy().into_owned();
    std::env::remove_var("KNOWLEDGE_SEA_DSH");
    std::env::remove_var("DEEPSEEK_HARNESS_COMMAND");

    let req = request(profile, CancellationToken::new());
    let err = DeepSeekHarnessAdapter
        .run(&req)
        .await
        .expect_err("missing explicit binary should fail");
    assert!(!err.retryable, "missing binary must be permanent");
    assert!(
        err.message.contains(&missing.display().to_string()),
        "error should include missing path: {}",
        err.message
    );

    // Also verify KNOWLEDGE_SEA_DSH override fails fast as non-retryable.
    let env_missing = root.path().join("env-missing-dsh");
    std::env::set_var("KNOWLEDGE_SEA_DSH", &env_missing);
    let profile2 = resolve_profile(
        root.path(),
        Some("repo-qa-default"),
        ProfileKind::AnswerQuestion,
    )
    .expect("profile2");
    let err2 = DeepSeekHarnessAdapter
        .run(&request(profile2, CancellationToken::new()))
        .await
        .expect_err("missing KNOWLEDGE_SEA_DSH should fail");
    std::env::remove_var("KNOWLEDGE_SEA_DSH");
    assert!(!err2.retryable, "missing KNOWLEDGE_SEA_DSH must be permanent");
    assert!(
        err2.message.contains(&env_missing.display().to_string()),
        "error should include env override path: {}",
        err2.message
    );
}

#[tokio::test]
async fn missing_working_dir_fails_permanently_and_names_cwd() {
    let _guard = env_lock().lock().await;
    let root = tempfile::tempdir().unwrap();
    write_profiles(root.path());
    let missing_cwd = root.path().join("missing-workdir");
    let mut profile = resolve_profile(
        root.path(),
        Some("repo-qa-default"),
        ProfileKind::AnswerQuestion,
    )
    .expect("profile");
    let BackendConfig::Dsh { binary, .. } = &mut profile.backend else {
        panic!("expected dsh backend");
    };
    *binary = "/bin/sh".into();
    std::env::remove_var("KNOWLEDGE_SEA_DSH");
    std::env::remove_var("DEEPSEEK_HARNESS_COMMAND");

    let mut req = request(profile, CancellationToken::new());
    req.working_dir = Some(missing_cwd.clone());
    let err = DeepSeekHarnessAdapter
        .run(&req)
        .await
        .expect_err("missing cwd should fail");
    assert!(!err.retryable, "missing cwd must be permanent");
    assert!(
        err.message.contains("工作目录不存在")
            && err.message.contains(&missing_cwd.display().to_string()),
        "unexpected error: {}",
        err.message
    );
}

#[cfg(unix)]
#[tokio::test]
async fn dangling_symlink_is_skipped_and_valid_fallback_is_selected() {
    let root = tempfile::tempdir().unwrap();
    write_profiles(root.path());
    let primary_dir = root.path().join("primary");
    let fallback_dir = root.path().join("fallback");
    std::fs::create_dir_all(&primary_dir).unwrap();
    std::fs::create_dir_all(&fallback_dir).unwrap();
    let dangling = primary_dir.join("dsh");
    std::os::unix::fs::symlink(root.path().join("missing-target"), &dangling).unwrap();
    let valid = fallback_dir.join("dsh");
    write_executable_script(&valid, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 1.0.0; exit 0; fi\nexit 0\n");

    let path_env = format!("{}:{}", primary_dir.display(), fallback_dir.display());
    let list = resolve_dsh_candidates_with("dsh", None, &path_env, None, &[]);
    assert!(!list.explicit);
    assert_eq!(list.candidates.first(), Some(&valid));
    assert!(
        list.skipped
            .iter()
            .any(|(p, reason)| p == &dangling && reason.contains("符号链接")),
        "expected dangling symlink in skipped: {:?}",
        list.skipped
    );

    let profile = resolve_profile(
        root.path(),
        Some("repo-qa-default"),
        ProfileKind::AnswerQuestion,
    )
    .expect("profile");
    let logs = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
    let logs_ref = logs.clone();
    let mut req = request(profile, CancellationToken::new());
    req.on_log = Arc::new(move |level, message| {
        logs_ref
            .lock()
            .unwrap()
            .push((level.to_string(), message.to_string()));
    });
    let selected = select_healthy_dsh_candidates("dsh", list, &req)
        .await
        .expect("should select fallback");
    assert_eq!(selected.first(), Some(&valid));
    let recorded = logs.lock().unwrap();
    assert!(
        recorded
            .iter()
            .any(|(lvl, msg)| lvl == "warn" && msg.contains(&valid.display().to_string())),
        "expected warn fallback log: {:?}",
        *recorded
    );
}

#[cfg(unix)]
#[tokio::test]
async fn corrupted_primary_candidate_recovers_to_healthy_secondary() {
    let root = tempfile::tempdir().unwrap();
    write_profiles(root.path());
    let primary_dir = root.path().join("primary");
    let secondary_dir = root.path().join("secondary");
    std::fs::create_dir_all(&primary_dir).unwrap();
    std::fs::create_dir_all(&secondary_dir).unwrap();
    let broken = primary_dir.join("dsh");
    write_executable_script(
        &broken,
        "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo \"Error: ERR_MODULE_NOT_FOUND\" >&2; exit 1; fi\nexit 1\n",
    );
    let healthy = secondary_dir.join("dsh");
    write_executable_script(
        &healthy,
        "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo \"0.3.0-rc.4\"; exit 0; fi\nexit 0\n",
    );

    let list = resolve_dsh_candidates_with(
        "dsh",
        None,
        &primary_dir.to_string_lossy(),
        None,
        &[healthy.clone()],
    );
    let profile = resolve_profile(
        root.path(),
        Some("repo-qa-default"),
        ProfileKind::AnswerQuestion,
    )
    .expect("profile");
    let logs = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
    let logs_ref = logs.clone();
    let mut req = request(profile, CancellationToken::new());
    req.on_log = Arc::new(move |level, message| {
        logs_ref
            .lock()
            .unwrap()
            .push((level.to_string(), message.to_string()));
    });
    let selected = select_healthy_dsh_candidates("dsh", list, &req)
        .await
        .expect("should recover to healthy secondary");
    assert_eq!(selected.first(), Some(&healthy));
    let recorded = logs.lock().unwrap();
    assert!(
        recorded.iter().any(|(lvl, msg)| lvl == "warn"
            && msg.contains(&broken.display().to_string())
            && msg.contains(&healthy.display().to_string())),
        "expected fallback warning mentioning both paths: {:?}",
        *recorded
    );
}

#[cfg(unix)]
#[tokio::test]
async fn all_broken_candidates_return_permanent_error_with_diagnostics() {
    let root = tempfile::tempdir().unwrap();
    write_profiles(root.path());
    let primary_dir = root.path().join("primary");
    std::fs::create_dir_all(&primary_dir).unwrap();
    let broken1 = primary_dir.join("dsh");
    write_executable_script(
        &broken1,
        "#!/bin/sh\necho \"ERR_MODULE_NOT_FOUND commander\" >&2\nexit 1\n",
    );
    let broken2 = root.path().join("app-dsh");
    write_executable_script(&broken2, "#!/bin/sh\necho \"boom\" >&2\nexit 2\n");

    let list = knowledge_sea_lib::harness::deepseek::DshCandidateList {
        explicit: false,
        candidates: vec![broken1.clone(), broken2.clone()],
        skipped: vec![],
    };
    let profile = resolve_profile(
        root.path(),
        Some("repo-qa-default"),
        ProfileKind::AnswerQuestion,
    )
    .expect("profile");
    let err = select_healthy_dsh_candidates("dsh", list, &request(profile, CancellationToken::new()))
        .await
        .expect_err("all broken candidates should fail");
    assert!(!err.retryable, "no healthy candidate must be permanent");
    assert!(err.message.contains(&broken1.display().to_string()));
    assert!(err.message.contains(&broken2.display().to_string()));
    assert!(err.message.contains("ERR_MODULE_NOT_FOUND"));
    assert!(err.message.contains("KNOWLEDGE_SEA_DSH"));
}

#[cfg(unix)]
#[tokio::test]
async fn dsh_steps_down_reasoning_on_zero_progress_max_tokens_and_marks_repair_truncated() {
    let _guard = env_lock().lock().await;
    let root = tempfile::tempdir().unwrap();
    write_profiles(root.path());
    let script = root.path().join("mock-dsh-max-tokens.sh");
    let seen_log = root.path().join("seen-reasoning.log");
    write_executable_script(
        &script,
        &format!(
            r#"#!/bin/sh
if [ "$1" = "--version" ]; then echo "0.3.0-rc.4"; exit 0; fi
PATCH=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--patch" ]; then shift; PATCH="$1"; fi
  shift
done
cat >/dev/null
REASONING=$(grep -E "reasoning:" "$PATCH" | head -n 1 | awk '{{print $2}}')
if [ -z "$REASONING" ]; then REASONING="off"; fi
echo "$REASONING" >> "{}"
if [ "$REASONING" = "max" ]; then
  printf '%s\n' '{{"type":"session","sessionId":"s-stepdown"}}'
  printf '%s\n' '{{"type":"final","sessionId":"s-stepdown","text":"","reason":{{"kind":"max-tokens"}}}}'
  exit 0
fi
if [ "$MOCK_MODE" = "repair_truncated" ]; then
  printf '%s\n' '{{"type":"final","text":"[{{\"line\":3}}","reason":{{"kind":"max-tokens"}}}}'
  exit 0
fi
printf '%s\n' '{{"type":"final","sessionId":"s-stepdown","text":"---\nslug: ok\n---\n\n## 正文\n\n完成\n\n## 参考来源\n\n无","reason":{{"kind":"completed"}}}}'
"#,
            seen_log.display()
        ),
    );

    let mut profile = resolve_profile(
        root.path(),
        Some("deep-research-default"),
        ProfileKind::GenerateArticle,
    )
    .unwrap();
    let BackendConfig::Dsh { binary, .. } = &mut profile.backend else {
        panic!("expected dsh");
    };
    *binary = script.to_string_lossy().into_owned();

    // 1) Article generation: max-tokens with empty output steps down max -> high and succeeds.
    let mut article_req = request(profile.clone(), CancellationToken::new());
    article_req.job_type = "generate_article".into();
    article_req.working_dir = Some(root.path().into());
    article_req.workspace_root = Some(root.path().into());
    let result = DeepSeekHarnessAdapter
        .run(&article_req)
        .await
        .expect("should recover by stepping down max -> high");
    assert!(result.output_text.contains("## 参考来源"));
    assert!(!result.truncated);
    let recorded = std::fs::read_to_string(&seen_log).unwrap();
    assert_eq!(recorded.lines().collect::<Vec<_>>(), vec!["max", "high"]);

    // 2) repair_diagrams: starts at high (not max) and returns truncated=true with partial output on max-tokens.
    std::fs::write(&seen_log, "").unwrap();
    std::env::set_var("MOCK_MODE", "repair_truncated");
    let mut repair_req = request(profile, CancellationToken::new());
    repair_req.job_type = "repair_diagrams".into();
    repair_req.working_dir = Some(root.path().into());
    repair_req.workspace_root = Some(root.path().into());
    let repair_res = DeepSeekHarnessAdapter
        .run(&repair_req)
        .await
        .expect("repair_diagrams should return truncated result instead of permanent error");
    std::env::remove_var("MOCK_MODE");
    assert!(repair_res.truncated);
    assert_eq!(repair_res.output_text, r#"[{"line":3}"#);
    assert_eq!(
        std::fs::read_to_string(&seen_log)
            .unwrap()
            .lines()
            .collect::<Vec<_>>(),
        vec!["high"]
    );
}
