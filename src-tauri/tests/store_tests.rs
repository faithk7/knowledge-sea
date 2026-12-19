mod common;

use knowledge_sea_lib::domain::{JobStatus, NoteKind, NoteStatus, ReplyAuthor, TopicStatus};
use knowledge_sea_lib::store::db::{lock_db, open_database, open_root_database, SharedDb};
use knowledge_sea_lib::store::queue::{backoff_ms, QueueStore};
use knowledge_sea_lib::store::search::{search_server, SearchQuery};
use knowledge_sea_lib::store::state::{fts_match_query, normalize_for_fts, StateStore};
use serde_json::json;
use std::path::Path;

fn stores() -> (SharedDb, StateStore, QueueStore) {
    let db = open_database(":memory:").expect("memory db");
    (db.clone(), StateStore::new(db.clone()), QueueStore::new(db))
}

#[test]
fn pulled_results_restore_completed_history_once() {
    let root = common::setup_root();
    let topic = uuid::Uuid::new_v4().to_string();
    let job = uuid::Uuid::new_v4().to_string();
    let time = "2026-01-01T00:00:00Z";
    let result = json!({
        "slug": "existing", "title": "Result", "topicId": topic, "jobId": job,
        "profileId": "deep-research-default", "createdAt": time,
        "topicCreatedAt": time, "startedAt": time, "finishedAt": time
    });
    common::write_file(
        root.path(),
        "content/results/existing.json",
        &result.to_string(),
    );
    for _ in 0..2 {
        let db = open_root_database(root.path()).unwrap();
        let state = StateStore::new(db.clone());
        let queue = QueueStore::new(db);
        let restored = state.get_topic(&topic).unwrap().unwrap();
        assert_eq!(restored.status, TopicStatus::Done);
        assert_eq!(restored.prompt, "");
        assert_eq!(restored.result_slug.as_deref(), Some("existing"));
        assert_eq!(queue.list_jobs(None).unwrap().len(), 1);
        assert_eq!(
            queue.get_job(&job).unwrap().unwrap().status,
            JobStatus::Done
        );
        assert!(queue.claim_next("test", None).unwrap().is_none());
    }
    let queue = QueueStore::new(open_root_database(root.path()).unwrap());
    queue.append_log(&job, "info", "test").unwrap();
    assert!(queue.delete_finished_job(&job).unwrap());
    assert!(queue.list_logs(&job).unwrap().is_empty());
    let db = open_root_database(root.path()).unwrap();
    assert!(QueueStore::new(db.clone()).get_job(&job).unwrap().is_none());
    let kept = StateStore::new(db).get_topic(&topic).unwrap().unwrap();
    assert!(kept.latest_job_id.is_none());
    assert_eq!(kept.result_slug.as_deref(), Some("existing"));
}

#[allow(clippy::too_many_arguments)]
fn write_search_article(
    root: &Path,
    slug: &str,
    title: &str,
    body: &str,
    topics: &[&str],
    tags: &[&str],
    published_at: &str,
    updated_at: Option<&str>,
) {
    let yaml_list = |values: &[&str]| {
        values
            .iter()
            .map(|v| format!("\"{v}\""))
            .collect::<Vec<_>>()
            .join(", ")
    };
    common::write_file(
        root,
        &format!("content/articles/{slug}/index.md"),
        &format!(
            "---\nslug: {slug}\ntitle: {title}\nsummary: 摘要 {slug}\ntopics: [{}]\ntags: [{}]\nlanguage: zh\nstatus: published\naccess: free\npublished_at: {published_at}\n{}---\n\n{body}\n",
            yaml_list(topics),
            yaml_list(tags),
            updated_at.map(|v| format!("updated_at: {v}\n")).unwrap_or_default()
        ),
    );
}

fn setup_search_root() -> (tempfile::TempDir, StateStore) {
    let root = tempfile::tempdir().expect("tempdir");
    common::write_taxonomy(root.path());
    write_search_article(
        root.path(),
        "alpha",
        "Alpha 深度研究",
        "知识库 深度研究",
        &["agents"],
        &["setup"],
        "2026-01-01",
        Some("2026-06-11T00:00:00.000Z"),
    );
    write_search_article(
        root.path(),
        "beta",
        "Beta 工作流",
        "普通正文",
        &["coding"],
        &["review"],
        "2026-06-10T00:00:00.000Z",
        None,
    );
    write_search_article(
        root.path(),
        "gamma",
        "Gamma 配置",
        "普通正文",
        &["agents"],
        &["review"],
        "2026-06-09T00:00:00.000Z",
        None,
    );
    let db = open_root_database_for_search(root.path());
    (root, StateStore::new(db))
}

fn open_root_database_for_search(root: &Path) -> SharedDb {
    knowledge_sea_lib::store::db::open_root_database(root).expect("open search db")
}


#[test]
fn normalize_for_fts_and_incremental_note_indexing_match_reference() {
    let (_db, state, _queue) = stores();
    assert_eq!(normalize_for_fts("深度研究"), "深 度 研 究");
    assert_eq!(
        fts_match_query("深度研究"),
        Some("\"深 度 研 究\"".to_string())
    );

    let article = common::article("alpha", "知识库 深度研究");
    assert!(state
        .ensure_search_index(std::slice::from_ref(&article))
        .unwrap());
    assert!(!state
        .ensure_search_index(std::slice::from_ref(&article))
        .unwrap());
    assert!(state
        .fts_lookup("知识库")
        .unwrap()
        .iter()
        .any(|(kind, id)| kind == "article" && id == "alpha"));

    let note = state
        .create_note(
            "alpha",
            NoteKind::Question,
            "增量索引验证",
            None,
            None,
            None,
            None,
            None,
        )
        .unwrap();
    assert!(state
        .fts_lookup("增量索引")
        .unwrap()
        .iter()
        .any(|(kind, id)| kind == "note" && id == &note.id));
    state
        .create_reply(
            &note.id,
            ReplyAuthor::Assistant,
            "回答包含独特关键词星海",
            None,
            None,
        )
        .unwrap();
    assert!(state
        .fts_lookup("星海")
        .unwrap()
        .iter()
        .any(|(kind, id)| kind == "note" && id == &note.id));
    state.delete_note(&note.id).unwrap();
    assert!(state.fts_lookup("星海").unwrap().is_empty());
}

#[test]
fn stars_notes_replies_and_topics_round_trip() {
    let (_db, state, _queue) = stores();
    state.set_starred("alpha", true).unwrap();
    assert!(state.is_starred("alpha").unwrap());
    assert!(state.list_starred_slugs().unwrap().contains("alpha"));
    state.set_starred("alpha", false).unwrap();
    assert!(!state.is_starred("alpha").unwrap());

    let note = state
        .create_note(
            "alpha",
            NoteKind::Question,
            "为什么？",
            Some("b-x-0"),
            Some("exact"),
            Some("prefix"),
            Some("suffix"),
            Some(NoteStatus::Open),
        )
        .unwrap();
    assert_eq!(
        state
            .get_note(&note.id)
            .unwrap()
            .unwrap()
            .block_id
            .as_deref(),
        Some("b-x-0")
    );
    let reply = state
        .create_reply(
            &note.id,
            ReplyAuthor::Assistant,
            "因为。",
            Some(&json!([{"label":"source"}])),
            None,
        )
        .unwrap();
    assert_eq!(
        state.list_replies(std::slice::from_ref(&note.id)).unwrap(),
        vec![reply]
    );
    let updated = state
        .update_note(&note.id, Some("更新后"), Some(NoteStatus::Answered))
        .unwrap()
        .unwrap();
    assert_eq!(updated.body, "更新后");
    assert_eq!(updated.status, NoteStatus::Answered);

    let topic = state
        .create_topic(
            "题目",
            "提示词",
            &["https://github.com/a/b".into()],
            "deep-research-default",
            None,
            &["agents".into()],
            &["setup".into()],
        )
        .unwrap();
    assert_eq!(topic.status, TopicStatus::Backlog);
    let topic = state
        .update_topic(
            &topic.id,
            Some(TopicStatus::Done),
            Some(Some("alpha")),
            Some(Some("job-1")),
        )
        .unwrap()
        .unwrap();
    assert_eq!(topic.result_slug.as_deref(), Some("alpha"));
    assert_eq!(topic.latest_job_id.as_deref(), Some("job-1"));
    assert_eq!(state.list_topics().unwrap().len(), 1);
    assert!(state.delete_topic(&topic.id).unwrap());
}

#[test]
fn search_server_applies_updated_order_filters_fts_notes_starred_and_pagination() {
    let (root, state) = setup_search_root();
    let base = SearchQuery::default();
    let results = search_server(&base, root.path(), &state).expect("search");
    assert_eq!(
        results
            .items
            .iter()
            .map(|a| a.slug.as_str())
            .collect::<Vec<_>>(),
        ["alpha", "beta", "gamma"]
    );
    assert_eq!(results.total, 3);
    assert_eq!(results.page, 1);
    assert_eq!(results.page_count, 1);
    assert_eq!(results.items[0].starred, Some(false));

    let query = SearchQuery {
        q: Some("深度研究".into()),
        ..Default::default()
    };
    assert_eq!(
        search_server(&query, root.path(), &state)
            .unwrap()
            .items
            .iter()
            .map(|a| a.slug.as_str())
            .collect::<Vec<_>>(),
        ["alpha"]
    );

    let query = SearchQuery {
        topics: vec!["coding".into()],
        ..Default::default()
    };
    assert_eq!(
        search_server(&query, root.path(), &state)
            .unwrap()
            .items
            .iter()
            .map(|a| a.slug.as_str())
            .collect::<Vec<_>>(),
        ["beta"]
    );
    let query = SearchQuery {
        topics: vec!["agents".into()],
        tags: vec!["setup".into()],
        ..Default::default()
    };
    assert_eq!(
        search_server(&query, root.path(), &state)
            .unwrap()
            .items
            .iter()
            .map(|a| a.slug.as_str())
            .collect::<Vec<_>>(),
        ["alpha"]
    );

    state.set_starred("beta", true).unwrap();
    let query = SearchQuery {
        starred: true,
        ..Default::default()
    };
    let starred = search_server(&query, root.path(), &state).unwrap();
    assert_eq!(
        starred
            .items
            .iter()
            .map(|a| a.slug.as_str())
            .collect::<Vec<_>>(),
        ["beta"]
    );
    assert_eq!(starred.items[0].starred, Some(true));

    state
        .create_note(
            "beta",
            NoteKind::Note,
            "这条笔记讨论发布流水线",
            None,
            None,
            None,
            None,
            None,
        )
        .unwrap();
    let query = SearchQuery {
        q: Some("流水线".into()),
        ..Default::default()
    };
    assert_eq!(search_server(&query, root.path(), &state).unwrap().total, 0);
    let query = SearchQuery {
        q: Some("流水线".into()),
        include_notes: true,
        ..Default::default()
    };
    assert_eq!(
        search_server(&query, root.path(), &state)
            .unwrap()
            .items
            .iter()
            .map(|a| a.slug.as_str())
            .collect::<Vec<_>>(),
        ["beta"]
    );

    let annotated = SearchQuery {
        include_notes: true,
        ..Default::default()
    };
    let result = search_server(&annotated, root.path(), &state).unwrap();
    assert_eq!(result.total, 1);
    assert_eq!(result.items[0].slug, "beta");

    for i in 0..22 {
        write_search_article(
            root.path(),
            &format!("extra-{i:02}"),
            &format!("Extra {i:02}"),
            "分页正文",
            &["agents"],
            &["setup"],
            "2026-01-01",
            None,
        );
    }
    let query = SearchQuery {
        page: Some(99),
        ..Default::default()
    };
    let page = search_server(&query, root.path(), &state).unwrap();
    assert_eq!(page.total, 25);
    assert_eq!(page.page_count, 2);
    assert_eq!(page.page, 2);
    assert_eq!(page.items.len(), 5);
}

#[test]
fn queue_enqueue_deduplicates_idempotency_and_claims_by_priority() {
    let (_db, _state, queue) = stores();
    let (low, _) = queue
        .enqueue_job(
            "low",
            &json!({}),
            "p",
            Some("same-key"),
            Some(0),
            None,
            None,
        )
        .unwrap();
    let (duplicate, deduplicated) = queue
        .enqueue_job("low", &json!({}), "p", Some("same-key"), None, None, None)
        .unwrap();
    assert!(deduplicated);
    assert_eq!(duplicate.id, low.id);
    queue
        .enqueue_job("high", &json!({}), "p", None, Some(10), None, None)
        .unwrap();

    let claimed = queue.claim_next("worker-a", None).unwrap().unwrap();
    assert_eq!(claimed.job_type, "high");
    assert_eq!(claimed.attempts, 1);
    let second = queue.claim_next("worker-a", None).unwrap().unwrap();
    assert_eq!(second.id, low.id);
    assert!(queue.claim_next("worker-a", None).unwrap().is_none());

    assert!(queue
        .complete_job(&second.id, "worker-a", &json!({"ok": true}))
        .unwrap());
    let (_fresh, deduplicated) = queue
        .enqueue_job("low", &json!({}), "p", Some("same-key"), None, None, None)
        .unwrap();
    assert!(!deduplicated, "a completed idempotency key may be reused");
}

#[test]
fn queue_distinct_claims_heartbeat_cancellation_and_terminal_retry() {
    let (_db, _state, queue) = stores();
    let (first, _) = queue
        .enqueue_job("a", &json!({}), "p", None, None, None, None)
        .unwrap();
    let (second, _) = queue
        .enqueue_job("b", &json!({}), "p", None, None, None, None)
        .unwrap();
    let claimed_a = queue.claim_next("pool", None).unwrap().unwrap();
    let claimed_b = queue.claim_next("pool", None).unwrap().unwrap();
    assert_ne!(claimed_a.id, claimed_b.id);
    assert!(!queue.delete_finished_job(&claimed_a.id).unwrap());
    assert!(queue.claim_next("pool", None).unwrap().is_none());

    assert!(queue
        .heartbeat(&claimed_a.id, "wrong-owner", None, None)
        .unwrap()
        .is_none());
    assert!(queue.start_attempt(&claimed_a.id, "pool", 10, Some(5)).unwrap());
    assert_eq!(
        queue
            .heartbeat(&claimed_a.id, "pool", Some("2026-01-02T03:04:05.000Z"), None)
            .unwrap()
            .unwrap()
            .lease_owner
            .as_deref(),
        Some("pool")
    );
    assert_eq!(
        queue.get_job(&claimed_a.id).unwrap().unwrap().last_activity_at.as_deref(),
        Some("2026-01-02T03:04:05.000Z")
    );
    queue.cancel_job(&claimed_a.id).unwrap();
    assert!(queue.is_cancel_requested(&claimed_a.id).unwrap());
    assert!(queue.finish_cancelled(&claimed_a.id, "pool").unwrap());

    let retried = queue
        .retry_job(
            &claimed_a.id,
            Some("new-profile"),
            Some("{\"prompt\":\"新提示词\"}"),
        )
        .unwrap()
        .unwrap();
    assert_eq!(retried.status, JobStatus::Queued);
    assert_eq!(retried.profile_id, "new-profile");
    assert_eq!(retried.attempts, 0);
    assert!(retried.payload_json.contains("新提示词"));
    assert!(!retried.cancel_requested);

    assert!(queue.active_job_ids().unwrap().contains(&second.id));
    assert!(
        queue.active_job_ids().unwrap().contains(&first.id)
            || queue.active_job_ids().unwrap().contains(&retried.id)
    );
}

#[test]
fn queue_backoff_retry_and_stale_lease_recovery() {
    assert_eq!(backoff_ms(1), 30_000);
    assert_eq!(backoff_ms(2), 120_000);
    assert_eq!(backoff_ms(3), 600_000);
    let (_db, _state, queue) = stores();
    let (job, _) = queue
        .enqueue_job("x", &json!({}), "p", None, None, Some(3), None)
        .unwrap();
    let claimed = queue.claim_next("w", None).unwrap().unwrap();
    queue.schedule_retry(&claimed, "transient").unwrap();
    let retry = queue.get_job(&job.id).unwrap().unwrap();
    assert_eq!(retry.status, JobStatus::Queued);
    assert_eq!(retry.error.as_deref(), Some("transient"));
    assert!(retry.lease_owner.is_none());
    assert!(
        queue.claim_next("w", None).unwrap().is_none(),
        "backoff run_after should prevent immediate reclaim"
    );

    let (one_shot, _) = queue
        .enqueue_job("one-shot", &json!({}), "p", None, None, Some(1), None)
        .unwrap();
    let claimed = queue.claim_next("w", Some(1)).unwrap().unwrap();
    assert_eq!(claimed.id, one_shot.id);
    assert_eq!(
        queue
            .recover_stale_jobs(Some(chrono::Utc::now().timestamp_millis() + 2_000), None)
            .unwrap()
            .len(),
        1
    );
    let recovered = queue.get_job(&one_shot.id).unwrap().unwrap();
    assert_eq!(recovered.status, JobStatus::Failed);
    assert!(recovered.error.unwrap().contains("租约过期"));
    assert!(queue
        .list_logs(&one_shot.id)
        .unwrap()
        .iter()
        .any(|log| log.level == "warn" && log.message.contains("租约过期")));
}

#[test]
fn stale_recovery_ignores_explicitly_active_jobs() {
    let (_db, _state, queue) = stores();
    let (job, _) = queue
        .enqueue_job("x", &json!({}), "p", None, None, None, None)
        .unwrap();
    queue.claim_next("w", Some(1)).unwrap();
    let active = std::collections::HashSet::from([job.id.clone()]);
    assert_eq!(
        queue
            .recover_stale_jobs(
                Some(chrono::Utc::now().timestamp_millis() + 2_000),
                Some(&active)
            )
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        queue.get_job(&job.id).unwrap().unwrap().status,
        JobStatus::Running
    );
}

#[test]
fn copied_real_database_rows_load() {
    let temp = tempfile::tempdir().expect("tempdir");
    let copied = common::copy_real_db(temp.path());
    let db = open_database(&copied).expect("open copied real db");
    let state = StateStore::new(db.clone());
    let queue = QueueStore::new(db.clone());

    let notes = state.list_notes(None).expect("load real notes");
    let topics = state.list_topics().expect("load real topics");
    let jobs = queue.list_jobs(Some(500)).expect("load real jobs");
    assert!(!topics.is_empty(), "real fixture DB should contain topics");
    assert!(!jobs.is_empty(), "real fixture DB should contain jobs");
    for job in &jobs {
        assert!(!job.job_type.is_empty());
        assert!(!job.payload_json.is_empty());
        let logs = queue.list_logs(&job.id).expect("load real job logs");
        assert!(logs.iter().all(|log| log.job_id == job.id));
    }

    let repo = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("repo root");

    // The copied DB is the only mutated connection; verify the source file still exists untouched.
    assert!(repo.join(".data/knowledge-sea.db").is_file());
    drop(state);
    drop(queue);
    let conn = lock_db(&db).unwrap();
    let note_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM notes", [], |row| row.get(0))
        .unwrap();
    assert_eq!(note_count as usize, notes.len());
}


#[test]
fn note_anchor_metadata_round_trips_and_updates() {
    let (_db, state, _queue) = stores();
    let metadata = knowledge_sea_lib::store::state::NoteAnchorMetadata {
        quote_raw: Some("const x = 1;\n".into()),
        snippet_kind: Some(knowledge_sea_lib::domain::SnippetKind::Code),
        snippet_language: Some("ts".into()),
        block_index: Some(3),
        anchor_section: Some("机制".into()),
        anchor_article_updated_at: Some("2026-01-03".into()),
    };
    let note = state
        .create_note_with_metadata(
            "alpha",
            NoteKind::Note,
            "代码笔记",
            Some("b-code"),
            Some("const x = 1;"),
            None,
            None,
            None,
            &metadata,
        )
        .expect("create note");
    let loaded = state.get_note(&note.id).expect("get").expect("note");
    assert_eq!(loaded.quote_raw.as_deref(), Some("const x = 1;\n"));
    assert_eq!(loaded.snippet_kind, Some(knowledge_sea_lib::domain::SnippetKind::Code));
    assert_eq!(loaded.snippet_language.as_deref(), Some("ts"));
    assert_eq!(loaded.block_index, Some(3));
    assert_eq!(loaded.anchor_section.as_deref(), Some("机制"));
    let updated = state
        .update_note_anchor(&note.id, Some("b-new"), Some(4), Some("新章节"), Some("2026-01-04"))
        .expect("update")
        .expect("note");
    assert_eq!(updated.block_id.as_deref(), Some("b-new"));
    assert_eq!(updated.block_index, Some(4));
    assert_eq!(updated.quote_exact.as_deref(), Some("const x = 1;"));
}

#[test]
fn publish_targets_and_settings_round_trip_with_secret_rejection() {
    let (db, state, _) = stores();
    let migrated: i64 = lock_db(&db)
        .expect("db lock")
        .query_row("SELECT COUNT(*) FROM schema_migrations WHERE version = 5", [], |row| row.get(0))
        .expect("migration count");
    assert_eq!(migrated, 1);

    let target = state
        .upsert_publish_target(
            "existing",
            "baidu-ku",
            "doc1",
            Some("https://ku/doc1"),
            Some("repo"),
            Some("parent"),
            Some("job1"),
            Some("hash1"),
            Some("2026-01-01T00:00:00Z"),
        )
        .expect("upsert target");
    assert_eq!(target.remote_id, "doc1");
    assert_eq!(state.list_publish_targets("existing").expect("list").len(), 1);
    assert_eq!(
        state.get_publish_target("existing", "baidu-ku").expect("get").expect("target").last_payload_hash.as_deref(),
        Some("hash1")
    );

    state
        .set_publish_settings(&json!({
            "uuapUsername": "alice",
            "baidu_ku": {"default_repo_id": "repo1", "default_parent_doc_id": "parent1", "ku_bin_path": "/bin/ku"}
        }))
        .expect("settings");
    let settings = state.get_publish_settings().expect("settings");
    assert_eq!(settings.get("uuapUsername").map(String::as_str), Some("alice"));
    assert_eq!(settings.get("kuRepoId").map(String::as_str), Some("repo1"));
    assert_eq!(settings.get("kuParentDocId").map(String::as_str), Some("parent1"));
    assert_eq!(settings.get("kuBinPath").map(String::as_str), Some("/bin/ku"));

    for key in ["token", "secret", "password", "cookie", "ak", "sk", "accessKey"] {
        assert!(state.set_publish_settings(&json!({key: "value"})).is_err(), "{key} must be rejected");
        assert!(state.set_publish_settings(&json!({"nested": {key: "value"}})).is_err(), "nested {key} must be rejected");
    }
}

#[test]
fn provider_cooldown_persists_and_respects_leases_and_cancellation() {
    use knowledge_sea_lib::harness::RateLimit;
    let root = tempfile::tempdir().unwrap();
    let file = root.path().join("queue.db");
    let claim = |queue: &QueueStore| {
        queue
            .enqueue_job(
                "answer_question",
                &json!({}),
                "p",
                None,
                None,
                Some(1),
                None,
            )
            .unwrap();
        queue.claim_next("worker", None).unwrap().unwrap()
    };
    let queue = QueueStore::new(open_database(&file).unwrap());
    let job = claim(&queue);
    let limit = Some(RateLimit {
        publish_started: false,
        retry_after_ms: Some(90000),
    });
    let mut stale = job.clone();
    stale.lease_owner = Some("other".into());
    assert!(queue
        .apply_provider_limit(&stale, "a", limit)
        .unwrap()
        .is_none());
    assert!(queue
        .apply_provider_limit(&job, "a", None)
        .unwrap()
        .is_none());
    let waiting = queue
        .apply_provider_limit(&job, "a", limit)
        .unwrap()
        .unwrap();
    assert_eq!(waiting.status, JobStatus::Queued);
    assert_eq!(waiting.rate_limit_wait_ms, 90000);
    assert_eq!(waiting.rate_limit_retries, 1);
    assert_eq!(waiting.attempts, 0);
    assert!(waiting.lease_owner.is_none());
    drop(queue);
    let queue = QueueStore::new(open_database(&file).unwrap());
    let sibling = claim(&queue);
    assert!(queue
        .apply_provider_limit(&sibling, "b", None)
        .unwrap()
        .is_none());
    let held = queue
        .apply_provider_limit(&sibling, "a", None)
        .unwrap()
        .unwrap();
    assert_eq!(held.run_after, waiting.run_after);
    assert_eq!(held.rate_limit_retries, 0);
    let cancel = claim(&queue);
    queue.cancel_job(&cancel.id).unwrap();
    let cancelled = queue
        .apply_provider_limit(&cancel, "a", limit)
        .unwrap()
        .unwrap();
    assert_eq!(cancelled.status, JobStatus::Cancelled);
    let exhausted = queue
        .apply_provider_limit(
            &claim(&queue),
            "b",
            Some(RateLimit {
                publish_started: false,
                retry_after_ms: Some(1801000),
            }),
        )
        .unwrap()
        .unwrap();
    assert_eq!(exhausted.status, JobStatus::Failed);
}
