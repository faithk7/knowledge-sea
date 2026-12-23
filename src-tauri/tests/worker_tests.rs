mod common;

use knowledge_sea_lib::domain::{JobStatus, NoteKind, TopicStatus};
use knowledge_sea_lib::harness::{HarnessError, HarnessRequest, HarnessResult, HarnessRunner};
use knowledge_sea_lib::store::db::{open_database, SharedDb};
use knowledge_sea_lib::store::queue::QueueStore;
use knowledge_sea_lib::store::state::StateStore;
use knowledge_sea_lib::worker::{run_job, start_worker_with_adapter, sync_job_side_effects};
use serde_json::json;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

fn stores() -> (SharedDb, StateStore, QueueStore) {
    let db = open_database(":memory:").expect("memory db");
    (db.clone(), StateStore::new(db.clone()), QueueStore::new(db))
}

fn setup_workspace() -> tempfile::TempDir {
    let root = common::setup_root();
    let source = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("repo")
        .join("config/profiles.yml");
    std::fs::create_dir_all(root.path().join("config")).expect("config dir");
    std::fs::copy(source, root.path().join("config/profiles.yml")).expect("copy profiles");
    root
}

type Behavior = Arc<dyn Fn(&HarnessRequest) -> HarnessResult + Send + Sync>;
#[derive(Clone)]
struct FakeAdapter {
    delay: Duration,
    behavior: Behavior,
    active: Arc<Mutex<usize>>,
    max_active: Arc<Mutex<usize>>,
}
impl FakeAdapter {
    fn new(
        delay: Duration,
        behavior: impl Fn(&HarnessRequest) -> HarnessResult + Send + Sync + 'static,
    ) -> Self {
        Self {
            delay,
            behavior: Arc::new(behavior),
            active: Arc::new(Mutex::new(0)),
            max_active: Arc::new(Mutex::new(0)),
        }
    }
    fn simple(delay: Duration) -> Self {
        Self::new(delay, |req| HarnessResult {
            output_text: format!("{} 的回答", req.job_id),
            ..Default::default()
        })
    }
    fn counts(&self) -> (usize, usize) {
        (
            *self.active.lock().expect("active"),
            *self.max_active.lock().expect("max"),
        )
    }
}
impl HarnessRunner for FakeAdapter {
    fn id(&self) -> &str {
        "deepseek-harness"
    }
    fn run<'a>(
        &'a self,
        req: &'a HarnessRequest,
    ) -> Pin<Box<dyn Future<Output = Result<HarnessResult, HarnessError>> + Send + 'a>> {
        Box::pin(async move {
            {
                let mut active = self.active.lock().expect("active");
                *active += 1;
                let mut max = self.max_active.lock().expect("max");
                *max = (*max).max(*active);
            }
            let cancelled = tokio::select! {
                _ = tokio::time::sleep(self.delay) => false,
                _ = req.cancellation.cancelled() => true,
            };
            *self.active.lock().expect("active") -= 1;
            if cancelled {
                Err(HarnessError::cancelled())
            } else {
                Ok((self.behavior)(req))
            }
        })
    }
}

#[derive(Clone, Copy)]
enum RepairMode {
    InterruptThenFix,
    AlwaysEmpty,
}

struct RepairAdapter {
    inner: knowledge_sea_lib::harness::DeepSeekHarnessAdapter,
    mode: RepairMode,
    research_calls: Arc<Mutex<usize>>,
    repair_calls: Arc<Mutex<usize>>,
}

impl RepairAdapter {
    fn new(mode: RepairMode) -> Self {
        Self {
            inner: knowledge_sea_lib::harness::DeepSeekHarnessAdapter,
            mode,
            research_calls: Arc::new(Mutex::new(0)),
            repair_calls: Arc::new(Mutex::new(0)),
        }
    }
    fn counts(&self) -> (usize, usize) {
        (
            *self.research_calls.lock().expect("research calls"),
            *self.repair_calls.lock().expect("repair calls"),
        )
    }
}

impl HarnessRunner for RepairAdapter {
    fn id(&self) -> &str {
        "deepseek-harness"
    }
    fn run<'a>(
        &'a self,
        req: &'a HarnessRequest,
    ) -> Pin<Box<dyn Future<Output = Result<HarnessResult, HarnessError>> + Send + 'a>> {
        Box::pin(async move {
            if req.job_type != "repair_diagrams" {
                *self.research_calls.lock().expect("research calls") += 1;
                return self.inner.run(req).await;
            }
            let call = {
                let mut calls = self.repair_calls.lock().expect("repair calls");
                *calls += 1;
                *calls
            };
            match self.mode {
                RepairMode::InterruptThenFix if call == 1 => {
                    Err(HarnessError::retryable("interrupted"))
                }
                RepairMode::InterruptThenFix => {
                    let line = serde_json::from_str::<Vec<serde_json::Value>>(&req.user_prompt)
                        .ok()
                        .and_then(|gaps| gaps.first()?.get("line")?.as_u64())
                        .unwrap_or(1);
                    Ok(HarnessResult {
                        output_text: json!([{ "line": line, "title": "提交", "kind": "activity", "nodes": ["校验", "提交"], "edges": [[0, 1, "通过"]] }]).to_string(),
                        ..Default::default()
                    })
                }
                RepairMode::AlwaysEmpty => Ok(HarnessResult {
                    output_text: "[]".into(),
                    ..Default::default()
                }),
            }
        })
    }
}

fn generated_output() -> HarnessResult {
    HarnessResult {
        output_text: r#"```markdown
---
slug: ""
title: ""
summary: 模型摘要
topics: [ghost-topic]
tags: [ghost-tag]
language: zh
status: draft
access: paid
published_at: 2030-01-01
---
## 核心结论

自动生成内容。
```"#
            .into(),
        citations: vec![knowledge_sea_lib::harness::HarnessCitation {
            label: "例子".into(),
            url: Some("https://example.com/ref".into()),
            source: "test".into(),
        }],
        ..Default::default()
    }
}

fn rewrite_output() -> HarnessResult {
    HarnessResult {
        output_text: r#"---
slug: evil-slug
title: 改写后的已有文章
summary: 改写摘要
topics: [ghost-topic]
tags: [setup,ghost]
language: zh
status: draft
access: paid
published_at: 2030-01-01
source:
  references: [https://example.com/new]
---

改写后的正文吸收了笔记结论。
"#
        .into(),
        ..Default::default()
    }
}

async fn wait_for(mut predicate: impl FnMut() -> bool, timeout: Duration) -> bool {
    let start = std::time::Instant::now();
    while start.elapsed() < timeout {
        if predicate() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    predicate()
}

#[test]
fn queued_cancelled_and_retried_jobs_sync_topic_and_note_status() {
    let (_db, state, queue) = stores();
    let topic = state
        .create_topic(
            "T",
            "P",
            &[],
            "deep-research-default",
            Some(TopicStatus::Queued),
            &[],
            &[],
        )
        .expect("topic");
    let (topic_job, _) = queue
        .enqueue_job(
            "generate_article",
            &json!({"topicId":topic.id,"title":"T","prompt":"P"}),
            "deep-research-default",
            None,
            None,
            None,
            None,
        )
        .expect("job");
    let cancelled = queue
        .cancel_job(&topic_job.id)
        .expect("cancel")
        .expect("job");
    sync_job_side_effects(&state, &cancelled, cancelled.status);
    assert_eq!(
        state
            .get_topic(&topic.id)
            .expect("get")
            .expect("topic")
            .status,
        TopicStatus::Failed
    );
    let retried = queue
        .retry_job(&topic_job.id, None, None)
        .expect("retry")
        .expect("job");
    sync_job_side_effects(&state, &retried, retried.status);
    let topic = state.get_topic(&topic.id).expect("get").expect("topic");
    assert_eq!(topic.status, TopicStatus::Queued);
    assert_eq!(topic.latest_job_id.as_deref(), Some(topic_job.id.as_str()));

    let note = state
        .create_note(
            "existing",
            NoteKind::Question,
            "Q",
            None,
            None,
            None,
            None,
            Some(knowledge_sea_lib::domain::NoteStatus::Queued),
        )
        .expect("note");
    let (note_job, _) = queue
        .enqueue_job(
            "answer_question",
            &json!({"noteId":note.id}),
            "repo-qa-default",
            None,
            None,
            None,
            None,
        )
        .expect("job");
    let cancelled = queue
        .cancel_job(&note_job.id)
        .expect("cancel")
        .expect("job");
    sync_job_side_effects(&state, &cancelled, cancelled.status);
    assert_eq!(
        state.get_note(&note.id).expect("get").expect("note").status,
        knowledge_sea_lib::domain::NoteStatus::Open
    );
}

#[tokio::test]
async fn answer_question_writes_reply_and_marks_note_answered() {
    let root = setup_workspace();
    let (_db, state, queue) = stores();
    let note = state
        .create_note(
            "existing",
            NoteKind::Question,
            "这个机制怎么工作？",
            None,
            None,
            None,
            None,
            None,
        )
        .expect("note");
    let payload = json!({"noteId": note.id});
    let (job, _) = queue
        .enqueue_job(
            "answer_question",
            &payload,
            "repo-qa-default",
            None,
            None,
            Some(1),
            None,
        )
        .expect("enqueue");
    let claimed = queue
        .claim_next("test-worker", Some(60_000))
        .expect("claim")
        .expect("job");
    assert_eq!(claimed.id, job.id);
    let adapter = Arc::new(FakeAdapter::simple(Duration::ZERO));
    assert!(
        run_job(
            root.path().to_path_buf(),
            claimed,
            queue.clone(),
            state.clone(),
            adapter,
            "test-worker",
            CancellationToken::new()
        )
        .await
    );
    assert_eq!(
        queue.get_job(&job.id).expect("get").expect("job").status,
        JobStatus::Done
    );
    assert_eq!(
        state.get_note(&note.id).expect("get").expect("note").status,
        knowledge_sea_lib::domain::NoteStatus::Answered
    );
    let replies = state.list_replies(&[note.id]).expect("replies");
    assert_eq!(replies.len(), 1);
    assert_eq!(
        replies[0].author,
        knowledge_sea_lib::domain::ReplyAuthor::Assistant
    );
}

#[tokio::test]
async fn generate_article_normalizes_frontmatter_publishes_and_updates_topic() {
    let root = setup_workspace();
    let (_db, state, queue) = stores();
    let topic = state
        .create_topic(
            "generated by worker",
            "研究生成机制",
            &[],
            "deep-research-default",
            Some(TopicStatus::Queued),
            &["agents".into()],
            &["setup".into()],
        )
        .expect("topic");
    let payload = json!({"topicId":topic.id,"title":"generated by worker","prompt":"研究生成机制","repos":[],"suggestedTopics":["agents"],"suggestedTags":["setup"]});
    let (job, _) = queue
        .enqueue_job(
            "generate_article",
            &payload,
            "deep-research-default",
            None,
            None,
            Some(1),
            None,
        )
        .expect("enqueue");
    let claimed = queue
        .claim_next("test-worker", Some(60_000))
        .expect("claim")
        .expect("job");
    let adapter = Arc::new(FakeAdapter::new(Duration::ZERO, |_| generated_output()));
    assert!(
        run_job(
            root.path().to_path_buf(),
            claimed,
            queue.clone(),
            state.clone(),
            adapter,
            "test-worker",
            CancellationToken::new()
        )
        .await
    );
    let done = queue.get_job(&job.id).expect("get").expect("job");
    assert_eq!(done.status, JobStatus::Done);
    let result: serde_json::Value =
        serde_json::from_str(done.result_json.as_deref().expect("result")).expect("json");
    assert_eq!(result["slug"], json!("generated-by-worker"));
    assert_eq!(result["title"], json!("generated by worker"));
    let topic = state.get_topic(&topic.id).expect("get").expect("topic");
    assert_eq!(topic.status, TopicStatus::Done);
    assert_eq!(topic.result_slug.as_deref(), Some("generated-by-worker"));
    let published = std::fs::read_to_string(
        root.path()
            .join("content/articles/generated-by-worker/index.md"),
    )
    .expect("published");
    assert!(published.contains("topics:\n- agents"), "{published}");
    assert!(published.contains("tags:\n- setup"), "{published}");
    assert!(published.contains("status: published"));
    assert!(published.contains("access: free"));
    assert!(published.contains("https://example.com/ref"));
    assert!(state
        .fts_lookup("自动生成")
        .expect("fts")
        .iter()
        .any(|(_, id)| id == "generated-by-worker"));
}

#[tokio::test]
async fn rewrite_recovers_generated_header_but_leaves_manual_articles_alone() {
    let original = include_str!("../../tests/fixtures/leaked-frontmatter.md");
    for (manual, prefix) in [(false, ""), (false, "# 模型标题\n\n"), (true, "")] {
        let root = setup_workspace();
        let path = "content/articles/legacy/index.md";
        let text = if manual {
            original.replace("origin: generated", "origin: manual")
        } else {
            original.replace(
                "---\nslug: model-slug",
                &format!("{prefix}---\nslug: model-slug"),
            )
        };
        common::write_file(root.path(), path, &text);
        let (_db, state, queue) = stores();
        let (job, _) = queue
            .enqueue_job(
                "rewrite_article",
                &json!({"slug":"existing"}),
                "deep-research-default",
                None,
                None,
                Some(3),
                None,
            )
            .unwrap();
        let claimed = queue
            .claim_next("worker", Some(60_000))
            .unwrap()
            .unwrap();
        let adapter = Arc::new(FakeAdapter::new(Duration::ZERO, |_| rewrite_output()));
        let ok = run_job(
            root.path().to_path_buf(),
            claimed,
            queue.clone(),
            state,
            adapter.clone(),
            "worker",
            CancellationToken::new(),
        )
        .await;
        let saved = std::fs::read_to_string(root.path().join(path)).unwrap();
        let backups = root.path().join(".data/revisions/legacy");
        if manual {
            assert!(!ok);
            assert_eq!(
                queue.get_job(&job.id).unwrap().unwrap().status,
                JobStatus::Failed
            );
            assert_eq!(adapter.counts().1, 0);
            assert_eq!(saved, text);
            assert!(!backups.exists());
        } else {
            assert!(ok, "{:?}", queue.get_job(&job.id).unwrap().unwrap().error);
            let backup = std::fs::read_dir(backups)
                .unwrap()
                .next()
                .unwrap()
                .unwrap()
                .path();
            assert_eq!(std::fs::read_to_string(backup).unwrap(), text);
            assert!(!saved.contains("model-slug"));
            assert!(saved.ends_with(&original[original.find("# 原始标题").unwrap()..]));
            let library = knowledge_sea_lib::content::load::load_content(root.path());
            assert!(library.errors.is_empty());
            let article = library
                .articles
                .iter()
                .find(|a| a.slug == "legacy")
                .unwrap();
            assert_eq!(article.title, "原始标题");
            assert_eq!(article.summary, "恢复摘要");
        }
    }
}

#[test]
fn rewrite_honors_deepwiki_opt_out_from_queue() {
    use knowledge_sea_lib::worker::rewrite_article::validate_payload;
    let payload = json!({"slug": "existing", "useDeepWiki": false});
    assert!(!validate_payload(&payload).unwrap().use_deepwiki);
    assert!(validate_payload(&json!({"slug": "existing"})).unwrap().use_deepwiki);
}

#[tokio::test]
async fn rewrite_inserts_only_valid_diagrams_and_preserves_original_on_failure() {
    for valid in [true, false] {
        let root = setup_workspace();
        let old = "旧章节的内容。".repeat(26);
        common::write_article(root.path(), "existing", &old);
        let file = root.path().join("content/articles/existing/index.md");
        let before = std::fs::read_to_string(&file).unwrap();
        let (_, state, queue) = stores();
        let (job, _) = queue.enqueue_job(
            "rewrite_article", &json!({"slug":"existing","instruction":"只补充写入机制"}),
            "deep-research-default", None, None, None, None,
        ).unwrap();
        let repairs = Arc::new(Mutex::new(0));
        let calls = repairs.clone();
        let adapter = FakeAdapter::new(Duration::ZERO, move |req| {
            let mut result = rewrite_output();
            if req.job_type == "repair_diagrams" {
                *calls.lock().unwrap() += 1;
                assert!(req.draft_store.is_none() && req.repos.is_empty());
                let gaps: Vec<serde_json::Value> = serde_json::from_str(&req.user_prompt).unwrap();
                assert_eq!(gaps.len(), 1);
                assert_eq!(gaps[0]["text"], "先校验版本再提交修改。");
                result.output_text = json!([{
                    "line": gaps[0]["line"], "kind":"activity", "title":"如何提交修改",
                    "nodes":["校验版本","提交修改"], "edges":[[0, if valid {1} else {9}, "通过"]]
                }]).to_string();
            } else {
                assert!(req.system_prompt.contains("先图后文"));
                result.output_text = result.output_text.replace(
                    "改写后的正文吸收了笔记结论。",
                    &format!("{old}\n\n### 机制：写入\n\n先校验版本再提交修改。"),
                );
            }
            result
        });
        let ok = run_job(
            root.path().into(), queue.claim_next("w", None).unwrap().unwrap(),
            queue.clone(), state, Arc::new(adapter), "w", CancellationToken::new(),
        ).await;
        let after = std::fs::read_to_string(&file).unwrap();
        assert_eq!(ok, valid, "{:?}", queue.get_job(&job.id).unwrap());
        if valid {
            assert_eq!(*repairs.lock().unwrap(), 1);
            assert!(after.contains("accTitle: 如何提交修改"));
            assert!(after.contains("```\n\n先校验版本再提交修改。"));
        } else {
            assert_eq!(*repairs.lock().unwrap(), 4);
            assert_eq!(after, before);
            assert_eq!(queue.get_job(&job.id).unwrap().unwrap().status, JobStatus::Failed);
            assert!(queue
                .get_job(&job.id)
                .unwrap()
                .unwrap()
                .error
                .unwrap_or_default()
                .contains("Markdown 校验失败"));
        }
    }
}

#[tokio::test]
async fn rewrite_article_preserves_identity_updates_time_backs_up_and_resolves_notes() {
    let root = setup_workspace();
    common::write_file(
        root.path(),
        "content/articles/existing/index.md",
        &common::article_markdown("existing", "已有文章", "已有正文", "2026-09-15", None),
    );
    let (_db, state, queue) = stores();
    let note = state
        .create_note(
            "existing",
            NoteKind::Note,
            "这里应补充结论",
            None,
            Some("已有正文"),
            None,
            None,
            None,
        )
        .expect("note");
    let payload = json!({"slug":"existing","instruction":"融入笔记结论","noteIds":[note.id],"markNotesResolved":true});
    let (job, _) = queue
        .enqueue_job(
            "rewrite_article",
            &payload,
            "deep-research-default",
            None,
            None,
            Some(1),
            None,
        )
        .expect("enqueue");
    let claimed = queue
        .claim_next("test-worker", Some(60_000))
        .expect("claim")
        .expect("job");
    let adapter = Arc::new(FakeAdapter::new(Duration::ZERO, |_| rewrite_output()));
    assert!(
        run_job(
            root.path().to_path_buf(),
            claimed,
            queue.clone(),
            state.clone(),
            adapter,
            "test-worker",
            CancellationToken::new()
        )
        .await
    );
    let done = queue.get_job(&job.id).expect("get").expect("job");
    assert_eq!(done.status, JobStatus::Done);
    let result: serde_json::Value =
        serde_json::from_str(done.result_json.as_deref().expect("result")).expect("json");
    assert_eq!(result["slug"], json!("existing"));
    assert_eq!(result["resolvedCount"], json!(1));
    let backup = result["backupPath"].as_str().expect("backup");
    assert!(backup.contains(".data/revisions/existing"));
    assert!(std::fs::read_to_string(backup)
        .expect("backup file")
        .contains("已有正文"));
    let text = std::fs::read_to_string(root.path().join("content/articles/existing/index.md"))
        .expect("rewritten");
    assert!(text.contains("改写后的正文吸收了笔记结论"));
    assert!(text.contains("slug: existing"));
    assert!(text.contains("published_at: 2026-09-15"));
    assert!(text.contains("updated_at:"));
    assert!(text.contains("status: published"));
    assert!(text.contains("access: free"));
    assert!(!text.contains("2030-01-01"));
    assert!(state
        .fts_lookup("改写后的正文")
        .expect("fts")
        .iter()
        .any(|(_, id)| id == "existing"));
    assert_eq!(
        state.get_note(&note.id).expect("get").expect("note").status,
        knowledge_sea_lib::domain::NoteStatus::Resolved
    );
}

#[tokio::test]
async fn rewrite_article_preserves_included_notes_even_if_clear_notes_is_true() {
    let root = setup_workspace();
    common::write_file(
        root.path(),
        "content/articles/existing/index.md",
        &common::article_markdown("existing", "已有文章", "已有正文", "2026-09-15", None),
    );
    let (_db, state, queue) = stores();
    let note = state
        .create_note(
            "existing",
            NoteKind::Note,
            "这条笔记处理后保留",
            None,
            Some("已有正文"),
            None,
            None,
            None,
        )
        .expect("note");
    let payload = json!({"slug":"existing","instruction":"融入笔记结论","noteIds":[note.id],"markNotesResolved":true,"clearNotes":true});
    let (job, _) = queue
        .enqueue_job(
            "rewrite_article",
            &payload,
            "deep-research-default",
            None,
            None,
            Some(1),
            None,
        )
        .expect("enqueue");
    let claimed = queue
        .claim_next("test-worker", Some(60_000))
        .expect("claim")
        .expect("job");
    let adapter = Arc::new(FakeAdapter::new(Duration::ZERO, |_| rewrite_output()));
    assert!(
        run_job(
            root.path().to_path_buf(),
            claimed,
            queue.clone(),
            state.clone(),
            adapter,
            "test-worker",
            CancellationToken::new()
        )
        .await
    );
    let done = queue.get_job(&job.id).expect("get").expect("job");
    assert_eq!(done.status, JobStatus::Done);
    let result: serde_json::Value =
        serde_json::from_str(done.result_json.as_deref().expect("result")).expect("json");
    assert_eq!(result["slug"], json!("existing"));
    assert_eq!(result["resolvedCount"], json!(1));
    assert_eq!(result["clearedCount"], json!(0));
    assert_eq!(
        state.get_note(&note.id).expect("get").expect("note").status,
        knowledge_sea_lib::domain::NoteStatus::Resolved
    );
    assert!(root
        .path()
        .join("content/articles/existing/index.md")
        .exists());
}

#[tokio::test]
async fn answer_question_code_commentary_uses_commentary_prompt_and_detached_quote_context() {
    let root = setup_workspace();
    common::write_file(
        root.path(),
        "content/articles/existing/index.md",
        &common::article_markdown("existing", "已有文章", "完全不同的正文", "2026-09-15", None),
    );
    let (_db, state, queue) = stores();
    let metadata = knowledge_sea_lib::store::state::NoteAnchorMetadata {
        quote_raw: Some("const answer = 42;\nconsole.log(answer);".into()),
        snippet_kind: Some(knowledge_sea_lib::domain::SnippetKind::Code),
        snippet_language: Some("ts".into()),
        ..Default::default()
    };
    let note = state
        .create_note_with_metadata(
            "existing",
            NoteKind::Note,
            "解释这段代码",
            Some("stale-block"),
            Some("const answer = 42;"),
            None,
            None,
            None,
            &metadata,
        )
        .expect("note");
    let payload = json!({"noteId": note.id, "mode": "code_commentary"});
    let (job, _) = queue
        .enqueue_job("answer_question", &payload, "repo-qa-default", None, None, Some(1), None)
        .expect("enqueue");
    let claimed = queue
        .claim_next("test-worker", Some(60_000))
        .expect("claim")
        .expect("job");
    let adapter = Arc::new(FakeAdapter::new(Duration::ZERO, |req| {
        assert!(req.system_prompt.contains("代码注释助手"));
        assert!(req.user_prompt.contains("const answer = 42;\nconsole.log(answer);"));
        assert!(req.user_prompt.contains("当前正文未找到精确匹配"));
        assert!(req.user_prompt.contains("片段类型：code"));
        HarnessResult {
            output_text: "```ts\nconst answer = 42; // 固定答案\nconsole.log(answer);\n```\n核心：输出固定答案。".into(),
            ..Default::default()
        }
    }));
    assert!(run_job(
        root.path().to_path_buf(),
        claimed,
        queue.clone(),
        state.clone(),
        adapter,
        "test-worker",
        CancellationToken::new()
    ).await);
    assert_eq!(queue.get_job(&job.id).expect("get").expect("job").status, JobStatus::Done);
    assert_eq!(
        state.get_note(&note.id).expect("get").expect("note").status,
        knowledge_sea_lib::domain::NoteStatus::Answered
    );
}

#[tokio::test]
async fn worker_enforces_concurrency_and_refills_slots() {
    let root = setup_workspace();
    let (_db, state, queue) = stores();
    let mut ids = Vec::new();
    for i in 0..3 {
        let note = state
            .create_note(
                "existing",
                NoteKind::Question,
                &format!("并发问题 {i}"),
                None,
                None,
                None,
                None,
                None,
            )
            .expect("note");
        ids.push(
            queue
                .enqueue_job(
                    "answer_question",
                    &json!({"noteId":note.id}),
                    "repo-qa-default",
                    None,
                    None,
                    Some(1),
                    None,
                )
                .expect("enqueue")
                .0
                .id,
        );
    }
    let adapter = Arc::new(FakeAdapter::simple(Duration::from_millis(100)));
    let counts_adapter = adapter.clone();
    let shutdown = CancellationToken::new();
    let worker = start_worker_with_adapter(
        root.path().to_path_buf(),
        state.clone(),
        queue.clone(),
        shutdown,
        adapter,
        2,
        Duration::from_millis(10),
    );
    let done = wait_for(
        || {
            ids.iter().all(|id| {
                queue
                    .get_job(id)
                    .ok()
                    .flatten()
                    .is_some_and(|j| j.status == JobStatus::Done)
            })
        },
        Duration::from_secs(5),
    )
    .await;
    worker.shutdown().await;
    assert!(done);
    let (active, max_active) = counts_adapter.counts();
    assert_eq!(active, 0);
    assert_eq!(max_active, 2);
}

#[tokio::test]
async fn cancelling_one_running_job_does_not_cancel_sibling() {
    let root = setup_workspace();
    let (_db, state, queue) = stores();
    let note_a = state
        .create_note(
            "existing",
            NoteKind::Question,
            "取消我",
            None,
            None,
            None,
            None,
            None,
        )
        .expect("note");
    let note_b = state
        .create_note(
            "existing",
            NoteKind::Question,
            "让我跑完",
            None,
            None,
            None,
            None,
            None,
        )
        .expect("note");
    let first = queue
        .enqueue_job(
            "answer_question",
            &json!({"noteId":note_a.id}),
            "repo-qa-default",
            None,
            None,
            Some(1),
            None,
        )
        .expect("enqueue")
        .0;
    let second = queue
        .enqueue_job(
            "answer_question",
            &json!({"noteId":note_b.id}),
            "repo-qa-default",
            None,
            None,
            Some(1),
            None,
        )
        .expect("enqueue")
        .0;
    let adapter = Arc::new(FakeAdapter::simple(Duration::from_millis(1000)));
    let counts_adapter = adapter.clone();
    let shutdown = CancellationToken::new();
    let worker = start_worker_with_adapter(
        root.path().to_path_buf(),
        state.clone(),
        queue.clone(),
        shutdown,
        adapter,
        2,
        Duration::from_millis(10),
    );
    assert!(
        wait_for(
            || counts_adapter.active.lock().map(|v| *v).unwrap_or(0) == 2,
            Duration::from_secs(2)
        )
        .await
    );
    queue.cancel_job(&first.id).expect("cancel");
    let finished = wait_for(
        || {
            queue
                .get_job(&first.id)
                .ok()
                .flatten()
                .is_some_and(|j| j.status == JobStatus::Cancelled)
                && queue
                    .get_job(&second.id)
                    .ok()
                    .flatten()
                    .is_some_and(|j| j.status == JobStatus::Done)
        },
        Duration::from_secs(6),
    )
    .await;
    worker.shutdown().await;
    assert!(finished);
    let logs = queue.list_logs(&first.id).expect("logs");
    assert!(logs.iter().any(|log| log.message == "收到取消请求，正在停止任务"));
    assert!(logs.iter().any(|log| log.message == "任务已取消"));
    assert_eq!(
        state
            .get_note(&note_a.id)
            .expect("get")
            .expect("note")
            .status,
        knowledge_sea_lib::domain::NoteStatus::Open
    );
    assert_eq!(
        state
            .get_note(&note_b.id)
            .expect("get")
            .expect("note")
            .status,
        knowledge_sea_lib::domain::NoteStatus::Answered
    );
    assert_eq!(state.list_replies(&[note_b.id]).expect("replies").len(), 1);
}

#[tokio::test]
async fn over_time_job_is_aborted_and_scheduled_for_retry() {
    let root = setup_workspace();
    let config = root.path().join("config/profiles.yml");
    let text = std::fs::read_to_string(&config)
        .expect("config")
        .replace("timeout_sec: 120", "timeout_sec: 1");
    std::fs::write(&config, text).expect("write config");
    let (_db, state, queue) = stores();
    let note = state
        .create_note(
            "existing",
            NoteKind::Question,
            "会超时的问题",
            None,
            None,
            None,
            None,
            None,
        )
        .expect("note");
    let (job, _) = queue
        .enqueue_job(
            "answer_question",
            &json!({"noteId":note.id}),
            "repo-qa-default",
            None,
            None,
            Some(3),
            None,
        )
        .expect("enqueue");
    let claimed = queue
        .claim_next("test-worker", Some(60_000))
        .expect("claim")
        .expect("job");
    let adapter = Arc::new(FakeAdapter::simple(Duration::from_secs(5)));
    let started = std::time::Instant::now();
    assert!(
        !run_job(
            root.path().to_path_buf(),
            claimed,
            queue.clone(),
            state.clone(),
            adapter,
            "test-worker",
            CancellationToken::new()
        )
        .await
    );
    assert!(started.elapsed() < Duration::from_secs(4));
    let job = queue.get_job(&job.id).expect("get").expect("job");
    assert_eq!(job.status, JobStatus::Queued);
    assert!(job.error.expect("error").contains("任务超时"));
}

#[tokio::test]
async fn unknown_type_and_bad_payload_fail_permanently() {
    let root = setup_workspace();
    let (_db, state, queue) = stores();
    let (unknown, _) = queue
        .enqueue_job(
            "mystery",
            &json!({}),
            "repo-qa-default",
            None,
            None,
            Some(1),
            None,
        )
        .expect("enqueue");
    let claimed = queue
        .claim_next("test-worker", Some(60_000))
        .expect("claim")
        .expect("job");
    let adapter = Arc::new(FakeAdapter::simple(Duration::ZERO));
    assert!(
        !run_job(
            root.path().to_path_buf(),
            claimed,
            queue.clone(),
            state.clone(),
            adapter.clone(),
            "test-worker",
            CancellationToken::new()
        )
        .await
    );
    let failed = queue.get_job(&unknown.id).expect("get").expect("job");
    assert_eq!(failed.status, JobStatus::Failed);
    assert!(failed.error.unwrap().contains("未知任务类型"));

    let (bad, _) = queue
        .enqueue_job(
            "answer_question",
            &json!({}),
            "repo-qa-default",
            None,
            None,
            Some(1),
            None,
        )
        .expect("enqueue");
    let claimed = queue
        .claim_next("test-worker", Some(60_000))
        .expect("claim")
        .expect("job");
    assert!(
        !run_job(
            root.path().to_path_buf(),
            claimed,
            queue.clone(),
            state.clone(),
            adapter,
            "test-worker",
            CancellationToken::new()
        )
        .await
    );
    let failed = queue.get_job(&bad.id).expect("get").expect("job");
    assert_eq!(failed.status, JobStatus::Failed);
    assert!(failed.error.unwrap().contains("payload"));
}

#[test]
fn generate_article_matches_labels_and_infers_topics_and_tags_from_content() {
    use knowledge_sea_lib::domain::{Taxonomy, TaxonomyTerm};
    use knowledge_sea_lib::worker::generate_article::{
        normalize_generated_markdown, GenerateArticlePayload,
    };

    let term = |id: &str, label: &str| TaxonomyTerm {
        id: id.into(),
        label: label.into(),
        description: None,
    };
    let taxonomy = Taxonomy {
        topics: vec![
            term("kimi-code", "Kimi Code"),
            term("mcp", "MCP 与工具协议"),
            term("agent-ui", "Agent UI 与交互协议"),
        ],
        tags: vec![
            term("setup", "安装配置"),
            term("protocol", "协议规范"),
            term("sandbox", "沙箱与安全"),
            term("typescript", "TypeScript"),
        ],
    };

    let label_matched = normalize_generated_markdown(
        "---\nslug: mcp-labels\ntitle: MCP 标签匹配\nsummary: 摘要\ntopics: [MCP 与工具协议, ghost-topic]\ntags: [协议规范, TypeScript, ghost-tag]\n---\n\n正文。\n",
        &GenerateArticlePayload {
            topic_id: "t1".into(),
            title: "MCP 标签匹配".into(),
            prompt: "研究".into(),
            repos: vec![],
            suggested_topics: vec![],
            suggested_tags: vec![],
        },
        "deep-research-default",
        &taxonomy,
        &[],
    )
    .expect("normalize");
    assert!(label_matched.contains("topics:\n- mcp"), "{label_matched}");
    assert!(
        label_matched.contains("tags:\n- protocol\n- typescript"),
        "{label_matched}"
    );

    let inferred = normalize_generated_markdown(
        "---\nslug: mcp-inferred\ntitle: MCP Apps Sandbox\nsummary: TypeScript MCP protocol sandbox\ntopics: [ghost-topic]\ntags: [ghost-tag]\n---\n\n基于 TypeScript 的 MCP protocol 与 sandbox 隔离实现。\n",
        &GenerateArticlePayload {
            topic_id: "t2".into(),
            title: "MCP Apps Sandbox".into(),
            prompt: "研究".into(),
            repos: vec!["https://github.com/modelcontextprotocol/ext-apps".into()],
            suggested_topics: vec![],
            suggested_tags: vec![],
        },
        "deep-research-default",
        &taxonomy,
        &[],
    )
    .expect("normalize");
    assert!(inferred.contains("topics:\n- mcp"), "{inferred}");
    assert!(!inferred.contains("kimi-code"), "{inferred}");
    assert!(inferred.contains("- protocol"), "{inferred}");
    assert!(inferred.contains("- sandbox"), "{inferred}");
    assert!(inferred.contains("- typescript"), "{inferred}");
}

#[test]
fn generate_article_resolves_three_tier_tags_and_rejects_weak_candidates() {
    use knowledge_sea_lib::domain::{Taxonomy, TaxonomyTerm};
    use knowledge_sea_lib::worker::generate_article::{
        format_tag_label, is_strong_tag, resolve_tags_with_tiers,
    };

    let term = |id: &str, label: &str| TaxonomyTerm {
        id: id.into(),
        label: label.into(),
        description: None,
    };
    let taxonomy = Taxonomy {
        topics: vec![term("agents", "Agent"), term("mcp", "MCP 与工具协议")],
        tags: vec![term("setup", "安装配置"), term("protocol", "协议规范")],
    };
    let topic_ids = taxonomy
        .topics
        .iter()
        .map(|term| term.id.clone())
        .collect::<Vec<_>>();
    assert!(is_strong_tag("iframe_sandbox", &topic_ids));
    assert!(is_strong_tag("postmessage-rpc", &topic_ids));
    for rejected in ["ai", "tool", "ghost-tag", "v2", "a-b-c-d", "agents"] {
        assert!(!is_strong_tag(rejected, &topic_ids), "{rejected}");
    }

    let resolution = resolve_tags_with_tiers(
        vec![
            "agents".into(),
            "ai".into(),
            "tool".into(),
            "ghost-tag".into(),
            "v2".into(),
            "a-b-c-d".into(),
            "iframe-sandbox".into(),
            "postmessage-rpc".into(),
        ],
        &["setup".into()],
        &[
            "protocol".into(),
            "mcp-server".into(),
            "ai".into(),
            "tool".into(),
        ],
        &taxonomy,
        "",
    );
    assert_eq!(
        resolution.tags,
        vec![
            "setup",
            "protocol",
            "mcp-server",
            "iframe-sandbox",
            "postmessage-rpc"
        ]
    );
    assert_eq!(
        resolution
            .new_terms
            .iter()
            .map(|term| (term.id.as_str(), term.label.as_str()))
            .collect::<Vec<_>>(),
        vec![
            ("mcp-server", "MCP Server"),
            ("iframe-sandbox", "Iframe Sandbox"),
            ("postmessage-rpc", "Postmessage RPC"),
        ]
    );
    assert_eq!(format_tag_label("grpc"), "gRPC");
    assert_eq!(format_tag_label("a2a"), "A2A");
}

#[test]
fn generated_tag_new_terms_are_auto_registered_without_duplicates() {
    use knowledge_sea_lib::domain::TaxonomyTerm;
    use knowledge_sea_lib::worker::generate_article::register_new_taxonomy_tags;

    let root = tempfile::tempdir().expect("tempdir");
    common::write_taxonomy(root.path());
    let terms = vec![
        TaxonomyTerm {
            id: "mcp-server".into(),
            label: "MCP Server".into(),
            description: None,
        },
        TaxonomyTerm {
            id: "iframe-sandbox".into(),
            label: "Iframe Sandbox".into(),
            description: None,
        },
        TaxonomyTerm {
            id: "setup".into(),
            label: "重复".into(),
            description: None,
        },
        TaxonomyTerm {
            id: "agents".into(),
            label: "主题冲突".into(),
            description: None,
        },
    ];
    let count = register_new_taxonomy_tags(root.path(), &terms).expect("register");
    assert_eq!(count, 2);
    let taxonomy_text =
        std::fs::read_to_string(root.path().join("content/taxonomy.yml")).expect("taxonomy");
    let taxonomy: serde_yaml::Value = serde_yaml::from_str(&taxonomy_text).expect("parse taxonomy");
    let tags = taxonomy["tags"].as_sequence().expect("tags");
    let ids = tags
        .iter()
        .filter_map(|term| term["id"].as_str())
        .collect::<Vec<_>>();
    assert!(ids.contains(&"mcp-server"));
    assert!(ids.contains(&"iframe-sandbox"));
    assert_eq!(ids.iter().filter(|id| **id == "setup").count(), 1);
    assert!(!ids.contains(&"agents"));
    assert_eq!(
        register_new_taxonomy_tags(root.path(), &terms).expect("register again"),
        0
    );
}

#[test]
fn generate_article_summary_extracts_body_intro_instead_of_leaking_prompt() {
    use knowledge_sea_lib::worker::generate_article::extract_intro_summary;

    let leaked = Some("请深入分析所关联的 GitHub 仓库，写一篇面向开发者的「高密度可视化 + 可复现核心代码」源码导读。".to_string());
    let body = "# 核心结论\n\n先给结论，再展开证据链。\n\n- **UI 是可寻址资源，而非工具返回值。** 宿主可在工具执行前预取模板。\n";
    let summary = extract_intro_summary(leaked, body, "ext-apps");
    assert!(!summary.contains("请深入分析所关联的 GitHub 仓库"));
    assert!(summary.contains("UI 是可寻址资源，而非工具返回值。"));
}

fn single_frontmatter_body(markdown: &str) -> &str {
    assert!(markdown.starts_with("---\n"), "{markdown}");
    assert_eq!(
        markdown.lines().filter(|line| *line == "---").count(),
        2,
        "normalized markdown must contain exactly one frontmatter block: {markdown}"
    );
    let closing = markdown
        .find("\n---\n")
        .expect("closing frontmatter delimiter");
    &markdown[closing + 5..]
}

fn normalization_taxonomy() -> knowledge_sea_lib::domain::Taxonomy {
    use knowledge_sea_lib::domain::{Taxonomy, TaxonomyTerm};
    let term = |id: &str, label: &str| TaxonomyTerm {
        id: id.into(),
        label: label.into(),
        description: None,
    };
    Taxonomy {
        topics: vec![term("agents", "Agent")],
        tags: vec![term("setup", "安装配置")],
    }
}

#[test]
fn article_fields_after_a_title_are_distinct_from_ordinary_dividers() {
    use knowledge_sea_lib::content::frontmatter::split_model_frontmatter;
    let body = "# 标题\n\n---\nslug: 示例\n---\n\n正文";
    assert_eq!(split_model_frontmatter(body).1, body);
    let (fm, body) = split_model_frontmatter(
        "# 模型标题\r\n\r\n---\r\ntitle: 导读\r\nslug: demo\r\nsummary: 摘要\r\n---\r\n正文",
    );
    assert_eq!(fm["summary"], "摘要");
    assert_eq!(body, "正文");
}

#[test]
fn unclosed_header_does_not_consume_sections_before_horizontal_rules() {
    use knowledge_sea_lib::content::frontmatter::split_model_frontmatter;
    let body = "# 标题\n\n开头。\n\n---\n\n结尾。";
    assert_eq!(
        split_model_frontmatter(&format!("---\ntitle: 标题\n\n{body}")).1,
        body
    );
}

#[test]
fn generate_normalization_strips_malformed_fenced_unclosed_and_duplicate_frontmatter() {
    use knowledge_sea_lib::worker::generate_article::{
        normalize_generated_markdown, GenerateArticlePayload,
    };

    let payload = GenerateArticlePayload {
        topic_id: "topic-1".into(),
        title: "Fallback Title".into(),
        prompt: "研究".into(),
        repos: vec![],
        suggested_topics: vec!["agents".into()],
        suggested_tags: vec!["setup".into()],
    };
    let cases = [
        "# 模型标题\n\n---\n\nslug: papermorph\ntitle: 源码导读\nsummary: 导读摘要\n---\n\n## 核心结论\n\n正文落点。",
        "---\nslug: valid\ntitle: Valid Title\nsummary: 摘要\ntopics: [agents]\ntags: [setup]\n---\n\n正文落点。\n",
        "---\nslug: malformed\ntitle: Malformed Title\nsummary: bad: colon\ntopics: [agents]\ntags: [setup]\n---\n\n正文落点。\n",
        "```markdown\n---\nslug: fenced\ntitle: Fenced Title\nsummary: 摘要\ntopics: [agents]\ntags: [setup]\n---\n\n正文落点。\n```\n",
        "---\nslug: first\ntitle: First Title\nsummary: 第一份摘要\ntopics: [agents]\ntags: [setup]\n---\n---\nslug: second\ntitle: Second Title\nsummary: 第二份摘要\ntopics: [agents]\ntags: [setup]\n---\n\n正文落点。\n",
        "研究进度：核对完成。\n\n---\nslug: unclosed\ntitle: Unclosed Title\nsummary: 摘要\ntopics: [agents]\ntags: [setup]\n\n## 核心结论\n\n正文落点。\n",
    ];

    for output in cases {
        let markdown = normalize_generated_markdown(
            output,
            &payload,
            "deep-research-default",
            &normalization_taxonomy(),
            &[],
        )
        .expect("normalize generated markdown");
        let body = single_frontmatter_body(&markdown);
        assert!(body.contains("正文落点。"), "{markdown}");
        assert!(!body.contains("slug:"), "{markdown}");
        assert!(!body.contains("topics:"), "{markdown}");
        assert!(!body.contains("研究进度"), "{markdown}");
    }
}

#[test]
fn rewrite_normalization_strips_malformed_fenced_and_duplicate_frontmatter() {
    use knowledge_sea_lib::domain::{Article, ArticleOrigin, ArticleSource, Language};
    use knowledge_sea_lib::worker::rewrite_article::normalize_rewrite_markdown_detailed;

    let article = Article {
        slug: "existing".into(),
        title: "旧标题".into(),
        summary: "旧摘要".into(),
        topics: vec!["agents".into()],
        tags: vec!["setup".into()],
        language: Language::Zh,
        published_at: "2026-09-15".into(),
        recommended: false,
        related: vec![],
        updated_at: None,
        source: Some(ArticleSource {
            origin: Some(ArticleOrigin::Generated),
            profile: Some("deep-research-default".into()),
            repos: vec![],
            references: vec!["https://example.com/old".into()],
            generated_at: Some("2026-09-15T00:00:00Z".into()),
        }),
        html: String::new(),
        markdown: String::new(),
        plain_text: String::new(),
        headings: vec![],
    };
    let cases = [
        "---\nslug: wrong\ntitle: Rewrite Title\nsummary: 改写摘要\ntopics: [agents]\ntags: [setup]\n---\n\n改写正文落点。\n",
        "---\nslug: wrong\ntitle: Rewrite Title\nsummary: bad: colon\ntopics: [agents]\ntags: [setup]\n---\n\n改写正文落点。\n",
        "```yaml\n---\nslug: wrong\ntitle: Rewrite Title\nsummary: 改写摘要\ntopics: [agents]\ntags: [setup]\n---\n\n改写正文落点。\n```\n",
        "---\nslug: wrong\ntitle: First Rewrite\nsummary: 第一份摘要\ntopics: [agents]\ntags: [setup]\n---\n---\nslug: wrong-again\ntitle: Second Rewrite\nsummary: 第二份摘要\ntopics: [agents]\ntags: [setup]\n---\n\n改写正文落点。\n",
    ];

    for output in cases {
        let normalized = normalize_rewrite_markdown_detailed(
            output,
            &article,
            "deep-research-default",
            &normalization_taxonomy(),
            &[],
            &[],
        )
        .expect("normalize rewrite markdown");
        let body = single_frontmatter_body(&normalized.markdown);
        assert!(body.contains("改写正文落点。"), "{}", normalized.markdown);
        assert!(!body.contains("slug:"), "{}", normalized.markdown);
        assert!(
            normalized.markdown.contains("slug: existing"),
            "{}",
            normalized.markdown
        );
        assert!(
            normalized.markdown.contains("updated_at:"),
            "{}",
            normalized.markdown
        );
    }
}

fn copy_publish_scripts(root: &Path) {
    let repo = Path::new(env!("CARGO_MANIFEST_DIR")).parent().expect("repo root");
    std::fs::create_dir_all(root.join("scripts/publish")).expect("script dir");
    for script in ["md_to_ku.py", "ku_publish_verify.py", "ku_bridge.py"] {
        std::fs::copy(
            repo.join("scripts/publish").join(script),
            root.join("scripts/publish").join(script),
        )
        .expect("copy publish script");
    }
}

fn write_fake_ku(root: &Path, diagram: bool) -> std::path::PathBuf {
    let path = root.join("fake-ku");
    let content = if diagram {
        r#"{"result":{"content":[{"type":"title","children":[{"text":"已有文章"}]},{"type":"diagram","children":[]}]}}"#
    } else {
        r#"{"result":{"content":[{"type":"title","children":[{"text":"已有文章"}]}]}}"#
    };
    std::fs::write(
        &path,
        format!(
            "#!/usr/bin/env bash\ncmd=\"$1\"; shift || true\ncase \"$cmd\" in\n  query-content) if printf '%s ' \"$@\" | grep -q -- '--show-doc-info=true'; then doc=\"\"; while [ \"$#\" -gt 0 ]; do if [ \"$1\" = \"--doc-id\" ]; then doc=\"$2\"; shift 2; else shift; fi; done; printf '{{\"result\":{{\"docInfo\":{{\"url\":\"https://ku.baidu-int.com/knowledge/space/group/repo/%s\"}}}}}}\\n' \"$doc\"; else echo '{content}'; fi ;;\n  edit-mdsl-content) echo '{{\"result\":{{\"publish\":{{\"status\":\"done\"}}}},\"publish\":{{\"status\":\"done\"}}}}' ;;\n  publish-doc) echo '{{\"result\":{{\"status\":\"done\"}}}}' ;;\n  create-doc) echo '{{\"returnCode\":200,\"result\":{{\"docGuid\":\"created-doc\",\"url\":\"https://ku.baidu-int.com/knowledge/created-doc\"}}}}' ;;\n  upload-attachment) echo '{{\"result\":{{\"attachId\":\"fake-attach\"}}}}' ;;\n  *) echo '{{\"result\":{{}}}}' ;;\nesac\n"
        ),
    )
    .expect("write fake ku");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).expect("chmod fake ku");
    }
    path
}

#[tokio::test]
async fn publish_baidu_ku_dsh_job_end_to_end_persists_target() {
    std::env::set_var("KU_VERIFY_WAIT", "0");
    std::env::set_var("KU_VERIFY_RETRIES", "1");
    let root = setup_workspace();
    copy_publish_scripts(root.path());
    let ku = write_fake_ku(root.path(), false);
    let (_db, state, queue) = stores();
    let full_url = "https://ku.baidu-int.com/knowledge/space/group/repo/doc1";
    state
        .upsert_publish_target("existing", "baidu-ku", "doc1", Some(full_url), None, None, None, None, None)
        .expect("seed target");
    let payload = json!({
        "slug": "existing", "mode": "update", "docId": "doc1", "username": "alice",
        "includeNotes": false, "kuBinPath": ku
    });
    let (job, _) = queue
        .enqueue_job("publish_baidu_ku", &payload, "ku-publish-default", None, None, None, None)
        .expect("enqueue");
    let claimed = queue.claim_next("test-worker", Some(60_000)).expect("claim").expect("job");
    let adapter = FakeAdapter::new(Duration::ZERO, |req| {
        assert_eq!(req.job_type, "publish_baidu_ku");
        assert_eq!(req.profile.id, "ku-publish-default");
        assert!(req.system_prompt.contains("ku-md-upload"));
        assert!(req.system_prompt.contains("mermaid-diagram-specialist"));
        assert!(req.system_prompt.contains("classDiagram"));
        assert!(req.system_prompt.contains("sequenceDiagram"));
        assert!(req.system_prompt.contains("stateDiagram-v2"));
        assert!(req.system_prompt.contains("1180"));
        assert!(req.user_prompt.contains("mermaid-diagram-specialist"));
        assert!(req.user_prompt.contains("classDiagram"));
        assert!(req.user_prompt.contains("md_to_ku.py"));
        assert!(req.user_prompt.contains("ku_publish_verify.py"));
        assert!(req.user_prompt.contains("\"docId\": \"doc1\""));
        assert!(req.user_prompt.contains("\"existingDocUrl\": \"https://ku.baidu-int.com/knowledge/space/group/repo/doc1\""));
        if let Some(dir) = &req.working_dir {
            std::fs::write(dir.join("ku-payload.md"), "<blockcode lang=\"ts\">const x = 1;</blockcode>\n").expect("write payload");
            std::fs::write(dir.join("ku-meta.json"), r#"{"code_blocks":1}"#).expect("write meta");
        }
        HarnessResult {
            output_text: json!({
                "ok": true,
                "docId": "doc1",
                "docUrl": "https://ku.baidu-int.com/knowledge/doc1",
                "verified": true,
                "verifiedCounts": {"code_blocks": 1, "dup_h1": 0},
                "fixesApplied": ["修复 1 处粗体隐患"],
                "warnings": []
            })
            .to_string(),
            ..Default::default()
        }
    });
    let ok = run_job(
        root.path().to_path_buf(),
        claimed,
        queue.clone(),
        state.clone(),
        Arc::new(adapter),
        "test-worker",
        CancellationToken::new(),
    )
    .await;
    let finished = queue.get_job(&job.id).expect("get").expect("job");
    assert!(ok, "job error: {:?}; logs: {:?}", finished.error, queue.list_logs(&job.id));
    assert_eq!(finished.status, JobStatus::Done);
    let result: serde_json::Value = serde_json::from_str(finished.result_json.as_deref().expect("result")).expect("result json");
    assert_eq!(result["engine"], "dsh");
    assert_eq!(result["slug"], "existing");
    assert_eq!(result["title"], "标题 existing");
    assert_eq!(result["mode"], "update");
    assert_eq!(result["docId"], "doc1");
    assert_eq!(result["docUrl"], full_url);
    assert_eq!(result["verified"], true);
    assert_eq!(result["fixesApplied"], json!(["修复 1 处粗体隐患"]));
    assert!(result["payloadHash"].as_str().unwrap().len() == 64);
    let target = state.get_publish_target("existing", "baidu-ku").expect("target").expect("target");
    assert_eq!(target.remote_id, "doc1");
    assert_eq!(target.remote_url.as_deref(), Some(full_url));
    assert_eq!(target.last_job_id.as_deref(), Some(job.id.as_str()));
    assert_eq!(target.last_payload_hash.as_deref(), result["payloadHash"].as_str());
}

#[tokio::test]
async fn publish_baidu_ku_create_resolves_full_doc_url_and_persists_target() {
    std::env::set_var("KU_VERIFY_WAIT", "0");
    std::env::set_var("KU_VERIFY_RETRIES", "1");
    let root = setup_workspace();
    copy_publish_scripts(root.path());
    let ku = write_fake_ku(root.path(), false);
    let (_db, state, queue) = stores();
    let payload = json!({
        "slug": "existing", "mode": "create", "title": "创建测试", "username": "alice",
        "includeNotes": false, "kuBinPath": ku
    });
    let (job, _) = queue
        .enqueue_job("publish_baidu_ku", &payload, "ku-publish-default", None, None, None, None)
        .expect("enqueue");
    let claimed = queue.claim_next("test-worker", Some(60_000)).expect("claim").expect("job");
    let adapter = FakeAdapter::new(Duration::ZERO, |req| {
        assert!(req.system_prompt.contains("mermaid-diagram-specialist"));
        assert!(req.system_prompt.contains("erDiagram"));
        assert!(req.user_prompt.contains("mermaid-diagram-specialist"));
        assert!(req.user_prompt.contains("sequenceDiagram"));
        assert!(req.user_prompt.contains("\"mode\": \"create\""));
        if let Some(dir) = &req.working_dir {
            std::fs::write(dir.join("ku-payload.md"), "<blockcode lang=\"ts\">const x = 1;</blockcode>\n").expect("write payload");
            std::fs::write(dir.join("ku-meta.json"), r#"{"code_blocks":1}"#).expect("write meta");
        }
        HarnessResult {
            output_text: json!({
                "ok": true,
                "docId": "created-doc",
                "docUrl": "https://ku.baidu-int.com/knowledge/created-doc",
                "verified": true,
                "verifiedCounts": {"code_blocks": 1, "dup_h1": 0},
                "fixesApplied": [],
                "warnings": []
            })
            .to_string(),
            ..Default::default()
        }
    });
    let ok = run_job(
        root.path().to_path_buf(),
        claimed,
        queue.clone(),
        state.clone(),
        Arc::new(adapter),
        "test-worker",
        CancellationToken::new(),
    )
    .await;
    let finished = queue.get_job(&job.id).expect("get").expect("job");
    assert!(ok, "job error: {:?}; logs: {:?}", finished.error, queue.list_logs(&job.id));
    assert_eq!(finished.status, JobStatus::Done);
    let result: serde_json::Value = serde_json::from_str(finished.result_json.as_deref().expect("result")).expect("result json");
    let full_url = "https://ku.baidu-int.com/knowledge/space/group/repo/created-doc";
    assert_eq!(result["slug"], "existing");
    assert_eq!(result["title"], "标题 existing");
    assert_eq!(result["mode"], "create");
    assert_eq!(result["docId"], "created-doc");
    assert_eq!(result["docUrl"], full_url);
    let target = state.get_publish_target("existing", "baidu-ku").expect("target").expect("target");
    assert_eq!(target.remote_id, "created-doc");
    assert_eq!(target.remote_url.as_deref(), Some(full_url));
    assert_eq!(target.last_job_id.as_deref(), Some(job.id.as_str()));
}

#[tokio::test]
async fn publish_baidu_ku_blocks_native_diagram_without_confirmation() {
    std::env::set_var("KU_VERIFY_WAIT", "0");
    std::env::set_var("KU_VERIFY_RETRIES", "1");
    let root = setup_workspace();
    copy_publish_scripts(root.path());
    let ku = write_fake_ku(root.path(), true);
    let (_db, state, queue) = stores();
    let payload = json!({
        "slug": "existing", "mode": "update", "docId": "doc1", "username": "alice",
        "includeNotes": false, "kuBinPath": ku
    });
    let (job, _) = queue
        .enqueue_job("publish_baidu_ku", &payload, "ku-publish-default", None, None, None, None)
        .expect("enqueue");
    let claimed = queue.claim_next("test-worker", Some(60_000)).expect("claim").expect("job");
    assert!(!run_job(
        root.path().to_path_buf(),
        claimed,
        queue.clone(),
        state.clone(),
        Arc::new(FakeAdapter::simple(Duration::ZERO)),
        "test-worker",
        CancellationToken::new(),
    ).await);
    let failed = queue.get_job(&job.id).expect("get").expect("job");
    assert_eq!(failed.status, JobStatus::Failed);
    assert!(failed.error.as_deref().unwrap_or("").contains("原生流程图"));
    assert!(state.get_publish_target("existing", "baidu-ku").expect("target").is_none());
}

#[tokio::test]
async fn article_clocks_distinguish_progress_from_heartbeats_and_resume_research() {
    let root = setup_workspace();
    common::write_article(root.path(), "existing", "原文");
    let config = root.path().join("config/profiles.yml");
    let binary = concat!(env!("CARGO_MANIFEST_DIR"), "/../tests/fixtures/dsh-checkpoint.cjs");
    let profiles = std::fs::read_to_string(&config).unwrap()
        .replace("binary: dsh", &format!("binary: {binary}"))
        .replace("idle_timeout_sec: 900", "idle_timeout_sec: 1")
        .replace("timeout_sec: 10800", "timeout_sec: 2");
    std::fs::write(config, profiles).unwrap();
    let (db, state, queue) = stores();
    for (instruction, reason) in [("pause", "无进展"), ("keep-progressing", "本次执行达到 2s")] {
        let (job, _) = queue.enqueue_job(
            "rewrite_article", &json!({"slug":"existing","instruction":instruction,"useDeepWiki":false}),
            "deep-research-default", None, None, Some(2), None,
        ).unwrap();
        let run = || run_job(
            root.path().into(), queue.claim_next("worker", None).unwrap().unwrap(),
            queue.clone(), state.clone(), Arc::new(knowledge_sea_lib::harness::DeepSeekHarnessAdapter),
            "worker", CancellationToken::new(),
        );
        assert!(!run().await);
        let waiting = queue.get_job(&job.id).unwrap().unwrap();
        assert_eq!(waiting.status, JobStatus::Queued);
        assert!(waiting.error.as_ref().unwrap().contains(reason), "{waiting:?}");
        assert!(waiting.attempt_started_at.is_none());
        let logs = queue.list_logs(&job.id).unwrap();
        assert_eq!(logs.iter().filter(|l| l.message.contains("任务超时")).count(), 1);
        assert!(logs.iter().all(|l| !l.message.contains("checkpoint-session")));
        assert!(logs.iter().all(|l| !l.message.contains("DSH：收到正文片段")));
        db.lock().unwrap().execute("UPDATE jobs SET run_after = created_at WHERE id = ?", [&job.id]).unwrap();
        assert!(run().await, "{:?}", queue.get_job(&job.id));
        let done = queue.get_job(&job.id).unwrap().unwrap();
        assert_eq!(done.attempts, 2);
        assert!(done.attempt_started_at > done.started_at);
        assert!(!queue.keep_research(&job.id).unwrap());
    }
}

#[tokio::test]
async fn resumes_diagram_repair_without_repeating_completed_research() {
    let root = setup_workspace();
    let config = root.path().join("config/profiles.yml");
    let binary = concat!(env!("CARGO_MANIFEST_DIR"), "/../tests/fixtures/dsh-checkpoint.cjs");
    let profiles = std::fs::read_to_string(&config)
        .unwrap()
        .replace("binary: dsh", &format!("binary: {binary}"));
    std::fs::write(config, profiles).unwrap();
    let (db, state, queue) = stores();
    let (job, _) = queue.enqueue_job(
        "rewrite_article",
        &json!({"slug":"existing","instruction":"pause-repair","useDeepWiki":false}),
        "deep-research-default", None, None, None, None,
    ).unwrap();
    let adapter = Arc::new(RepairAdapter::new(RepairMode::InterruptThenFix));
    let run = || run_job(
        root.path().into(), queue.claim_next("worker", None).unwrap().unwrap(),
        queue.clone(), state.clone(), adapter.clone(), "worker", CancellationToken::new(),
    );
    assert!(!run().await);
    let repair_source: Option<String> = db.lock().unwrap()
        .query_row("SELECT repair_source FROM article_drafts WHERE job_id = ?", [&job.id], |row| row.get(0))
        .unwrap();
    assert!(repair_source.as_deref().is_some_and(|source| source.contains("机制：提交")));
    db.lock().unwrap().execute("UPDATE jobs SET run_after = created_at WHERE id = ?", [&job.id]).unwrap();
    assert!(run().await, "{:?}", queue.get_job(&job.id));
    assert_eq!(adapter.counts(), (1, 2));
    assert!(queue.list_logs(&job.id).unwrap().iter().any(|log| log.message == "已恢复补图前的完整草稿"));
    assert!(!queue.keep_research(&job.id).unwrap());
}

#[tokio::test]
async fn permanent_validation_failure_preserves_checkpoint_and_manual_retry_resumes_draft() {
    let root = setup_workspace();
    let config = root.path().join("config/profiles.yml");
    let binary = concat!(env!("CARGO_MANIFEST_DIR"), "/../tests/fixtures/dsh-checkpoint.cjs");
    let profiles = std::fs::read_to_string(&config)
        .unwrap()
        .replace("binary: dsh", &format!("binary: {binary}"));
    std::fs::write(config, profiles).unwrap();
    let (db, state, queue) = stores();
    let (job, _) = queue.enqueue_job(
        "rewrite_article",
        &json!({"slug":"existing","instruction":"pause-repair","useDeepWiki":false}),
        "deep-research-default", None, None, None, None,
    ).unwrap();
    let adapter = Arc::new(RepairAdapter::new(RepairMode::AlwaysEmpty));
    let run = |a: Arc<dyn HarnessRunner>| run_job(
        root.path().into(), queue.claim_next("worker", None).unwrap().unwrap(),
        queue.clone(), state.clone(), a, "worker", CancellationToken::new(),
    );
    assert!(!run(adapter.clone()).await);
    assert_eq!(adapter.counts(), (1, 4));
    let failed = queue.get_job(&job.id).unwrap().unwrap();
    assert_eq!(failed.status, JobStatus::Failed);
    assert!(failed.error.as_deref().unwrap_or("").contains("Markdown 校验失败"));
    let repair_source: Option<String> = db.lock().unwrap()
        .query_row("SELECT repair_source FROM article_drafts WHERE job_id = ?", [&job.id], |row| row.get(0))
        .unwrap();
    assert!(repair_source.is_some());
    queue.retry_job(&job.id, None, None).unwrap();
    let fix_adapter = Arc::new(RepairAdapter::new(RepairMode::InterruptThenFix));
    // InterruptThenFix fails call 1 with retryable error, then succeeds after resuming draft (0 extra research calls).
    assert!(!run(fix_adapter.clone()).await);
    db.lock().unwrap().execute("UPDATE jobs SET run_after = created_at WHERE id = ?", [&job.id]).unwrap();
    assert!(run(fix_adapter.clone()).await, "{:?}", queue.get_job(&job.id));
    assert_eq!(fix_adapter.counts(), (0, 2));
    assert_eq!(queue.get_job(&job.id).unwrap().unwrap().status, JobStatus::Done);
}

#[tokio::test]
async fn pre_publish_validation_repairs_invalid_mermaid_and_reports_exact_reason() {
    let root = setup_workspace();
    let (_, state, queue) = stores();
    let topic = state
        .create_topic("MermaidFix", "Explain", &[], "deep-research-default", None, &[], &[])
        .unwrap();
    let (job, _) = queue
        .enqueue_job(
            "generate_article",
            &json!({"topicId": topic.id, "title": "MermaidFix", "prompt": "Explain"}),
            "deep-research-default",
            None,
            None,
            None,
            None,
        )
        .unwrap();
    let seen = Arc::new(Mutex::new(Vec::<String>::new()));
    let seen_ref = seen.clone();
    let adapter = FakeAdapter::new(Duration::ZERO, move |req| {
        if req.job_type == "generate_article" {
            return HarnessResult {
                output_text: "```mermaid\nflowchart TD\n  accTitle: 坏图\n  A@{ img: \"https://example.com/p.png\" } --> B\n```\n".into(),
                ..Default::default()
            };
        }
        let items: Vec<serde_json::Value> = serde_json::from_str(&req.user_prompt).unwrap();
        seen_ref
            .lock()
            .unwrap()
            .push(items[0]["error"].as_str().unwrap_or("").to_string());
        HarnessResult {
            output_text: json!([{
                "line": items[0]["line"],
                "source": "flowchart TD\n  accTitle: 修好的图\n  A[客户端] --> B[服务端]"
            }])
            .to_string(),
            ..Default::default()
        }
    });
    let ok = run_job(
        root.path().into(),
        queue.claim_next("w", None).unwrap().unwrap(),
        queue.clone(),
        state,
        Arc::new(adapter),
        "w",
        CancellationToken::new(),
    )
    .await;
    assert!(ok, "{:?}", queue.get_job(&job.id));
    assert!(seen.lock().unwrap()[0].contains("img/icon"));
    let published = std::fs::read_to_string(root.path().join("content/articles/mermaidfix/index.md")).unwrap();
    assert!(published.contains("修好的图"));
    assert!(!published.contains("@{ img:"));
}

#[tokio::test]
async fn validation_repair_preserves_mindmap_acctitle_entities_previous_error_and_saves_checkpoint_on_zero_gaps() {
    // 1) Mindmap repair preserves raw accTitle + generic text (doesn't splice render-prepared output),
    //    preserves fence indentation, and sends previousError into Round 2.
    {
        let root = setup_workspace();
        let (_, state, queue) = stores();
        let topic = state
            .create_topic("MindmapFix", "Explain", &[], "deep-research-default", None, &[], &[])
            .unwrap();
        let (job, _) = queue
            .enqueue_job(
                "generate_article",
                &json!({"topicId": topic.id, "title": "MindmapFix", "prompt": "Explain"}),
                "deep-research-default",
                None,
                None,
                None,
                None,
            )
            .unwrap();
        let prev_seen = Arc::new(Mutex::new(Option::<String>::None));
        let prev_seen_ref = prev_seen.clone();
        let adapter = FakeAdapter::new(Duration::ZERO, move |req| {
            if req.job_type == "generate_article" {
                return HarnessResult {
                    output_text: "- 概念图\n  ```mermaid\n  mindmap\n    accTitle: 核心职责\n    root((系统))\n    ::icon(fa fa-book)\n  ```\n".into(),
                    ..Default::default()
                };
            }
            let items: Vec<serde_json::Value> = serde_json::from_str(&req.user_prompt).unwrap();
            let line = items[0]["line"].as_u64().unwrap();
            if let Some(prev) = items[0].get("previousError").and_then(|v| v.as_str()) {
                *prev_seen_ref.lock().unwrap() = Some(prev.to_string());
                return HarnessResult {
                    output_text: json!([{
                        "line": line,
                        "source": "mindmap\n  accTitle: 核心职责\n  root((系统))\n    Map<K, V>\n    执行"
                    }])
                    .to_string(),
                    ..Default::default()
                };
            }
            // Round 1 deliberately returns a still-invalid directive to trigger Round 2 previousError.
            HarnessResult {
                output_text: json!([{
                    "line": line,
                    "source": "mindmap\n  accTitle: 核心职责\n  root((系统))\n  ::icon(fa fa-bug)"
                }])
                .to_string(),
                ..Default::default()
            }
        });
        let ok = run_job(
            root.path().into(),
            queue.claim_next("w", None).unwrap().unwrap(),
            queue.clone(),
            state,
            Arc::new(adapter),
            "w",
            CancellationToken::new(),
        )
        .await;
        assert!(ok, "{:?}", queue.get_job(&job.id));
        assert!(prev_seen
            .lock()
            .unwrap()
            .as_deref()
            .is_some_and(|s| s.contains("icon")));
        let published = std::fs::read_to_string(root.path().join("content/articles/mindmapfix/index.md")).unwrap();
        assert!(published.contains("  ```mermaid\n  mindmap\n    accTitle: 核心职责"), "{published}");
        assert!(published.contains("Map<K, V>"), "{published}");
        assert!(!published.contains("#60;"), "{published}");
    }

    // 2) Zero paragraph gaps + unfixable pre-publish validation error still persists repair_source.
    {
        let root = setup_workspace();
        let (db, state, queue) = stores();
        let topic = state
            .create_topic("ZeroGapFail", "Explain", &[], "deep-research-default", None, &[], &[])
            .unwrap();
        let (job, _) = queue
            .enqueue_job(
                "generate_article",
                &json!({"topicId": topic.id, "title": "ZeroGapFail", "prompt": "Explain"}),
                "deep-research-default",
                None,
                None,
                None,
                None,
            )
            .unwrap();
        let adapter = FakeAdapter::new(Duration::ZERO, move |_req| HarnessResult {
            output_text: "## 总览\n\n短正文。\n\n<script>alert(1)</script>\n".into(),
            ..Default::default()
        });
        assert!(!run_job(
            root.path().into(),
            queue.claim_next("w", None).unwrap().unwrap(),
            queue.clone(),
            state,
            Arc::new(adapter),
            "w",
            CancellationToken::new(),
        )
        .await);
        let failed = queue.get_job(&job.id).unwrap().unwrap();
        assert_eq!(failed.status, JobStatus::Failed);
        assert!(failed.error.as_deref().unwrap_or("").contains("原始 HTML"));
        let repair_source: Option<String> = db
            .lock()
            .unwrap()
            .query_row("SELECT repair_source FROM article_drafts WHERE job_id = ?", [&job.id], |row| row.get(0))
            .unwrap();
        assert!(repair_source.as_deref().is_some_and(|s| s.contains("短正文。")));
    }
}

#[tokio::test]
async fn dsh_rate_limit_releases_slot_and_recovers_on_next_attempt() {
    let root = setup_workspace();
    let config = root.path().join("config/profiles.yml");
    let binary = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../tests/fixtures/dsh-rate-limit.cjs"
    );
    let profiles = std::fs::read_to_string(&config).unwrap();
    std::fs::write(
        &config,
        profiles.replace("binary: dsh", &format!("binary: {binary}")),
    )
    .unwrap();
    let (db, state, queue) = stores();
    let note = state
        .create_note(
            "existing",
            NoteKind::Question,
            "Q",
            None,
            None,
            None,
            None,
            None,
        )
        .unwrap();
    let payload = json!({"noteId": note.id});
    let (job, _) = queue
        .enqueue_job(
            "answer_question",
            &payload,
            "repo-qa-default",
            None,
            None,
            Some(1),
            None,
        )
        .unwrap();
    let run = |adapter: Arc<dyn HarnessRunner>| {
        run_job(
            root.path().into(),
            queue.claim_next("w", None).unwrap().unwrap(),
            queue.clone(),
            state.clone(),
            adapter,
            "w",
            CancellationToken::new(),
        )
    };
    assert!(!run(Arc::new(knowledge_sea_lib::harness::DeepSeekHarnessAdapter)).await);
    let waiting = queue.get_job(&job.id).unwrap().unwrap();
    assert_eq!(waiting.status, JobStatus::Queued);
    assert_eq!(waiting.rate_limit_wait_ms, 47000);
    assert_eq!(waiting.attempts, 0);
    let sibling = queue
        .enqueue_job(
            "answer_question",
            &payload,
            "deep-research-default",
            None,
            None,
            None,
            None,
        )
        .unwrap()
        .0;
    let adapter = Arc::new(FakeAdapter::simple(Duration::ZERO));
    assert!(!run(adapter.clone()).await);
    assert_eq!(adapter.counts(), (0, 0));
    queue.cancel_job(&sibling.id).unwrap();
    db.lock()
        .unwrap()
        .execute_batch("UPDATE jobs SET run_after = ''; UPDATE provider_cooldowns SET next_ms = 0")
        .unwrap();
    assert!(run(adapter).await);
    assert_eq!(state.list_replies(&[note.id]).unwrap().len(), 1);
}
