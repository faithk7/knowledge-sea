use knowledge_sea_lib::content::blocks::{extract_blocks, ContentBlock};
use knowledge_sea_lib::content::load::load_content;

mod common;
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

fn repo_root() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("repo root")
}

fn fixture_blocks() -> BTreeMap<String, Vec<ContentBlock>> {
    let text = fs::read_to_string(repo_root().join("src-tauri/fixtures/block-anchors.json"))
        .expect("block fixture");
    serde_json::from_str(&text).expect("parse block fixture")
}

fn source_markdown(slug: &str) -> String {
    let path = if slug == "__synthetic_duplicate__" {
        repo_root().join("src-tauri/fixtures/synthetic-duplicate.md")
    } else {
        repo_root()
            .join("content/articles")
            .join(slug)
            .join("index.md")
    };
    let raw = fs::read_to_string(path).unwrap_or_else(|e| panic!("read {slug}: {e}"));
    if slug == "__synthetic_duplicate__" {
        return raw;
    }
    let re = regex::Regex::new(r"(?s)^---\r?\n.*?\r?\n---[ \t]*(?:\r?\n(.*))?$")
        .expect("frontmatter regex");
    re.captures(&raw)
        .and_then(|caps| caps.get(1).map(|m| m.as_str().to_string()))
        .unwrap_or_default()
}

fn first_difference<T: PartialEq + std::fmt::Debug>(actual: &[T], expected: &[T]) -> String {
    let mut out = String::new();
    for i in 0..actual.len().max(expected.len()) {
        match (actual.get(i), expected.get(i)) {
            (Some(a), Some(e)) if a == e => {}
            (a, e) => {
                out.push_str(&format!("index {i}\nactual:   {a:?}\nexpected: {e:?}\n"));
                break;
            }
        }
    }
    if out.is_empty() && actual.len() != expected.len() {
        out.push_str(&format!(
            "length actual={} expected={}",
            actual.len(),
            expected.len()
        ));
    }
    out
}

#[test]
fn golden_block_anchor_parity() {
    let fixtures = fixture_blocks();
    assert_eq!(
        fixtures.len(),
        10,
        "fixture should cover synthetic + 9 live articles"
    );
    let mut failures = Vec::new();
    for (slug, expected) in fixtures {
        let actual = extract_blocks(&source_markdown(&slug));
        if actual != expected {
            failures.push(format!(
                "== {slug}: actual {} blocks, expected {} blocks ==\n{}",
                actual.len(),
                expected.len(),
                first_difference(&actual, &expected)
            ));
        }
    }
    assert!(failures.is_empty(), "\n{}", failures.join("\n"));
}

#[test]
fn golden_heading_parity() {
    let text = fs::read_to_string(repo_root().join("src-tauri/fixtures/headings.json"))
        .expect("heading fixture");
    let expected: BTreeMap<String, Vec<knowledge_sea_lib::domain::ArticleHeading>> =
        serde_json::from_str(&text).expect("parse heading fixture");
    assert_eq!(expected.len(), 9, "fixture should cover 9 live articles");
    let content = load_content(repo_root());
    assert!(
        content.errors.is_empty(),
        "content errors:\n{}",
        content.errors.join("\n")
    );
    let mut failures = Vec::new();
    for (slug, expected_headings) in expected {
        let article = content
            .articles
            .iter()
            .find(|a| a.slug == slug)
            .unwrap_or_else(|| panic!("missing article {slug}"));
        if article.headings != expected_headings {
            failures.push(format!(
                "== {slug}: actual {} headings, expected {} headings ==\n{}",
                article.headings.len(),
                expected_headings.len(),
                first_difference(&article.headings, &expected_headings)
            ));
        }
    }
    assert!(failures.is_empty(), "\n{}", failures.join("\n"));
}

#[test]
fn fixture_files_are_json_objects() {
    let blocks: Value = serde_json::from_str(
        &fs::read_to_string(repo_root().join("src-tauri/fixtures/block-anchors.json")).unwrap(),
    )
    .unwrap();
    let headings: Value = serde_json::from_str(
        &fs::read_to_string(repo_root().join("src-tauri/fixtures/headings.json")).unwrap(),
    )
    .unwrap();
    assert!(blocks.is_object());
    assert!(headings.is_object());
}

fn stage_article(root: &Path, slug: &str, body: &str) -> std::path::PathBuf {
    common::write_file(
        root,
        &format!(".data/staging/{slug}/index.md"),
        &common::article_markdown(slug, &format!("标题 {slug}"), body, "2026-09-16", None),
    );
    root.join(".data/staging").join(slug)
}

#[test]
fn by_newest_uses_latest_addition_or_update_with_publication_fallback() {
    use knowledge_sea_lib::content::meta::by_newest;
    let mut items = [
        common::meta("published-new", "2026-06-10T00:00:00.000Z", None),
        common::meta(
            "updated-older",
            "2026-01-01T00:00:00.000Z",
            Some("2026-06-11T00:00:00.000Z"),
        ),
        common::meta(
            "stale-update",
            "2026-06-08T00:00:00.000Z",
            Some("2026-01-01T00:00:00.000Z"),
        ),
    ];
    items.sort_by(by_newest);
    assert_eq!(
        items.iter().map(|a| a.slug.as_str()).collect::<Vec<_>>(),
        ["updated-older", "published-new", "stale-update"]
    );

    let mut generated_early = common::meta("z-early", "2026-12-07T00:00:00.000Z", None);
    generated_early.source = Some(knowledge_sea_lib::domain::ArticleSource {
        origin: Some(knowledge_sea_lib::domain::ArticleOrigin::Generated),
        profile: None,
        repos: vec![],
        references: vec![],
        generated_at: Some("2026-12-07T07:59:43.489Z".into()),
    });
    let mut generated_late = generated_early.clone();
    generated_late.slug = "b-late".into();
    generated_late.source.as_mut().unwrap().generated_at = Some("2026-12-07T09:58:09.465Z".into());
    generated_late.published_at = "2026-12-01T00:00:00.000Z".into();
    let plain = common::meta("a-no-generated", "2026-12-07T00:00:00.000Z", None);
    let mut tied = [generated_early, plain, generated_late];
    tied.sort_by(by_newest);
    assert_eq!(
        tied.iter().map(|a| a.slug.as_str()).collect::<Vec<_>>(),
        ["b-late", "z-early", "a-no-generated"]
    );
}

#[test]
fn featured_and_related_recommendations_match_reference_ordering() {
    use knowledge_sea_lib::content::recommend::{featured, related_to};
    let mut stale = common::meta("stale-pick", "2025-06-01T00:00:00.000Z", None);
    stale.recommended = true;
    let mut refreshed = common::meta(
        "refreshed-pick",
        "2025-01-01T00:00:00.000Z",
        Some("2026-01-01T00:00:00.000Z"),
    );
    refreshed.recommended = true;
    let index = vec![
        stale,
        refreshed,
        common::meta("new-published", "2026-05-01T00:00:00.000Z", None),
        common::meta(
            "newly-updated",
            "2026-01-01T00:00:00.000Z",
            Some("2026-06-01T00:00:00.000Z"),
        ),
    ];
    assert_eq!(
        featured(&index, Some(4))
            .iter()
            .map(|a| a.slug.as_str())
            .collect::<Vec<_>>(),
        [
            "refreshed-pick",
            "stale-pick",
            "newly-updated",
            "new-published"
        ]
    );

    let mut article = common::meta("self", "2026-01-01T00:00:00.000Z", None);
    article.topics = vec!["t".into()];
    article.tags = vec!["x".into(), "y".into()];
    article.related = vec![
        "manual".into(),
        "manual".into(),
        "self".into(),
        "ghost".into(),
    ];
    let mut two = common::meta("two", "2026-01-01T00:00:00.000Z", None);
    two.topics = vec!["t".into()];
    two.tags = vec!["x".into()];
    let mut one_new = common::meta("one-new", "2026-05-01T00:00:00.000Z", None);
    one_new.tags = vec!["x".into()];
    let mut one_old = common::meta("one-old", "2026-02-01T00:00:00.000Z", None);
    one_old.tags = vec!["y".into()];
    let index = vec![
        article.clone(),
        common::meta("manual", "2026-01-01T00:00:00.000Z", None),
        two,
        one_new,
        one_old,
        common::meta("none", "2026-01-01T00:00:00.000Z", None),
    ];
    assert_eq!(
        related_to(&article, &index, None)
            .iter()
            .map(|a| a.slug.as_str())
            .collect::<Vec<_>>(),
        ["manual", "two", "one-new", "one-old"]
    );
}

#[test]
fn reading_emphasis_preserves_anchors_and_literal_contexts() {
    use knowledge_sea_lib::content::markdown::{render_markdown, RenderContext};
    let source = "队列 **状态** ==已完成==，::principle[职责分离]，::warning[过期]，::success[已恢复]。\n\n`==a==` [::warning[链接]](https://example.org) ::unknown[保留] x == y == z\n\n```ts\n::success[示例]\n```";
    let html = render_markdown(source, &mut RenderContext::new("."));
    assert_eq!(html.matches("data-emphasis=").count(), 4, "{html}");
    for role in ["key", "principle", "warning", "success"] {
        assert!(html.contains(&format!("data-emphasis=\"{role}\"")));
    }
    let blocks = extract_blocks(source);
    assert_eq!(
        blocks[0],
        extract_blocks("队列 状态 已完成，职责分离，过期，已恢复。")[0]
    );
    for block in blocks {
        assert!(
            html.contains(&format!("data-block-id=\"{}\"", block.id)),
            "{html}"
        );
    }
    for value in [
        "==a==",
        "::warning[链接]",
        "::unknown[保留]",
        "x == y == z",
        "::success[示例]",
    ] {
        assert!(html.contains(value));
    }
}

#[test]
fn prepare_mermaid_accepts_safe_diagrams_and_rejects_active_content() {
    use knowledge_sea_lib::content::mermaid::{mermaid_title, prepare_mermaid, validate_mermaid};
    let sequence = "sequenceDiagram\n  accTitle: 启动与就绪\n  R->>X: install(); ensure(masterId)\n  A->>B: Observable<BaseEvent> Map<K, V> Array<string> Promise<void>";
    let prepared = prepare_mermaid(sequence).expect("safe sequence diagram");
    assert!(prepared.contains("install()#59; ensure(masterId)"));
    assert!(prepared.contains("Observable#60;BaseEvent#62;"));
    assert!(prepared.contains("Map#60;K, V#62;"));
    assert!(prepared.contains("Array#60;string#62;"));
    assert!(prepared.contains("Promise#60;void#62;"));
    assert_eq!(mermaid_title(sequence).as_deref(), Some("启动与就绪"));
    assert_eq!(mermaid_title("sequenceDiagram\n  accTitle : spaced"), None);
    let map = "mindmap\n  accTitle: 任务职责\n  root((执行))\n    领取\n    保存\n    style guide\n    click handler";
    assert_eq!(
        prepare_mermaid(map).unwrap(),
        "mindmap\n  root((执行))\n    领取\n    保存\n    style guide\n    click handler"
    );
    assert_eq!(mermaid_title("timeline\n  第一版 : 发布"), None);
    assert!(prepare_mermaid("timeline\n  初版 : style guide").is_some());

    let bloub = "sequenceDiagram\n  accTitle: 纹理加载失败时旧头像如何保留并重试\n  participant Res as 纹理资源\n  participant Img as 图片加载\n  Res->>Img: 解码 WebP\n  Img-->>Res: 图片元素";
    assert!(validate_mermaid(bloub).is_ok());
    let icon_alias = "sequenceDiagram\n  accTitle: 图标\n  participant A as 应用\n  participant Icon as 图标库\n  A->>Icon: 加载 icon: home";
    assert!(validate_mermaid(icon_alias).is_ok());
    assert!(prepare_mermaid("flowchart TD\n  A[img: x] --> B").is_some());
    assert!(prepare_mermaid("flowchart TD\n  A[\"x<y\"]\n  B[\"y>z\"]\n  A --> B").is_some());

    assert_eq!(
        prepare_mermaid("flowchart TD\n  A[one;two] --> B"),
        Some("flowchart TD\n  A[one;two] --> B".to_string())
    );
    for (blocked, expected_code) in [
        ("mindmap\n  root\n  ::icon(fa fa-book)", "icon_directive"),
        ("sequenceDiagram\n%%{init:{}}%%\nA->>B: hi", "directive"),
        ("sequenceDiagram\nA->>B: <script>alert(1)</script>", "unsafe_html"),
        ("flowchart TD\nA --> B\nclick A \"https://example.com\"", "command"),
        ("flowchart TD\nstyle A fill:red", "command"),
        ("flowchart TD\nA@{ img: \"https://example.com/p.png\" }", "embedded_attr"),
        ("flowchart TD\nA@{ icon: \"fa:user\" }", "embedded_attr"),
        ("flowchart TD\nA[url(x)]", "embedded_url"),
    ] {
        let err = validate_mermaid(blocked).expect_err(&format!("should reject {blocked:?}"));
        assert_eq!(err.code, expected_code, "wrong code for {blocked:?}: {err}");
    }
}

#[test]
fn worker_default_concurrency_is_five() {
    assert_eq!(
        knowledge_sea_lib::worker::runner::DEFAULT_WORKER_CONCURRENCY,
        5
    );
}

#[test]
fn publish_staged_article_validates_copies_assets_and_removes_staging() {
    use knowledge_sea_lib::content::publish::{publish_staged_article, PublishOptions};
    let root = common::setup_root();
    let staging = stage_article(root.path(), "new-article", "![图](./assets/a.png)");
    std::fs::create_dir_all(staging.join("assets")).unwrap();
    std::fs::write(staging.join("assets/a.png"), b"png-bytes").unwrap();

    let result = publish_staged_article(&staging, root.path(), &PublishOptions::default())
        .expect("publish valid article");
    assert_eq!(result.slug, "new-article");
    assert_eq!(result.assets.len(), 1);
    assert!(root
        .path()
        .join("content/articles/new-article/index.md")
        .is_file());
    assert!(root
        .path()
        .join("public/media")
        .join(&result.assets[0].name)
        .is_file());
    assert!(!staging.exists());
}

#[test]
fn publish_tolerates_stale_links_in_existing_articles_but_not_in_staged_article() {
    use knowledge_sea_lib::content::publish::{publish_staged_article, PublishOptions};
    let root = common::setup_root();
    common::write_article(
        root.path(),
        "existing",
        "参见 [已删除文章](/articles/deleted-slug/)",
    );

    let staging = stage_article(root.path(), "new-article", "新文章正文");
    publish_staged_article(&staging, root.path(), &PublishOptions::default())
        .expect("stale links in untouched existing articles are non-fatal");
    assert!(root
        .path()
        .join("content/articles/new-article/index.md")
        .is_file());

    let broken = stage_article(
        root.path(),
        "broken-article",
        "坏链接 [missing](/articles/definitely-missing/)",
    );
    let error = publish_staged_article(&broken, root.path(), &PublishOptions::default())
        .expect_err("broken links in the staged article itself must remain fatal");
    assert!(
        error
            .to_string()
            .contains("链接的文章 definitely-missing 不存在或未发布"),
        "{error}"
    );
    assert!(!root.path().join("content/articles/broken-article").exists());
}

#[test]
fn publish_rejects_invalid_markdown_without_touching_formal_library() {
    use knowledge_sea_lib::content::publish::{publish_staged_article, PublishOptions};
    let root = common::setup_root();
    let staging = stage_article(root.path(), "bad-article", "<script>alert(1)</script>");
    let error = publish_staged_article(&staging, root.path(), &PublishOptions::default())
        .expect_err("invalid markdown must fail");
    assert!(error.to_string().contains("原始 HTML"), "{error}");
    assert!(!root.path().join("content/articles/bad-article").exists());
    assert!(
        staging.join("index.md").is_file(),
        "failed staging input is left for inspection"
    );
}

#[test]
fn publish_rejects_leaked_frontmatter_but_allows_horizontal_rules() {
    use knowledge_sea_lib::content::publish::{publish_staged_article, PublishOptions};
    let root = common::setup_root();
    let leaked = stage_article(
        root.path(),
        "leaked-frontmatter",
        "---\nslug: leaked-frontmatter\ntitle: 泄漏标题\nsummary: 泄漏摘要\n---\n\n正文",
    );
    let error = publish_staged_article(&leaked, root.path(), &PublishOptions::default())
        .expect_err("frontmatter-like body must fail");
    assert!(error.to_string().contains("frontmatter"), "{error}");
    assert!(!root
        .path()
        .join("content/articles/leaked-frontmatter")
        .exists());

    let horizontal_rule = stage_article(
        root.path(),
        "horizontal-rule",
        "前半部分。\n\n---\n\n后半部分。",
    );
    publish_staged_article(&horizontal_rule, root.path(), &PublishOptions::default())
        .expect("ordinary horizontal rules remain valid markdown");
    assert!(root
        .path()
        .join("content/articles/horizontal-rule/index.md")
        .is_file());
}

#[test]
fn publish_overwrite_saves_revision_backup_before_atomic_replacement() {
    use knowledge_sea_lib::content::publish::{publish_staged_article, PublishOptions};
    let root = common::setup_root();
    let original_path = root.path().join("content/articles/existing/index.md");
    let original = std::fs::read_to_string(&original_path).unwrap();
    let staging = stage_article(root.path(), "existing", "改写后的正文");
    let options = PublishOptions {
        overwrite_slug: Some("existing".into()),
        revision_id: Some("job-1".into()),
    };
    let result =
        publish_staged_article(&staging, root.path(), &options).expect("overwrite publish");
    let backup = result.backup_path.expect("revision backup path");
    assert!(backup.contains(".data/revisions/existing"), "{backup}");
    assert_eq!(std::fs::read_to_string(&backup).unwrap(), original);
    let rewritten = std::fs::read_to_string(&original_path).unwrap();
    assert!(rewritten.contains("改写后的正文"));
    assert!(!staging.exists());
}

fn stores_for_root(
    root: &Path,
) -> (
    knowledge_sea_lib::store::db::SharedDb,
    knowledge_sea_lib::store::state::StateStore,
    knowledge_sea_lib::store::queue::QueueStore,
) {
    let db = knowledge_sea_lib::store::db::open_root_database(root).expect("open root db");
    (
        db.clone(),
        knowledge_sea_lib::store::state::StateStore::new(db.clone()),
        knowledge_sea_lib::store::queue::QueueStore::new(db),
    )
}

#[test]
fn trash_delete_moves_article_and_cleans_state_atomically() {
    use knowledge_sea_lib::content::delete::delete_article_by_slug;
    use knowledge_sea_lib::domain::{NoteKind, ReplyAuthor, TopicStatus};
    let root = common::setup_root();
    let (_db, state, queue) = stores_for_root(root.path());
    state.set_starred("existing", true).unwrap();
    let note = state
        .create_note(
            "existing",
            NoteKind::Question,
            "笔记包含珊瑚词",
            None,
            None,
            None,
            None,
            None,
        )
        .unwrap();
    state
        .create_reply(
            &note.id,
            ReplyAuthor::Assistant,
            "回复包含鲸落词",
            None,
            None,
        )
        .unwrap();
    let topic = state
        .create_topic("T", "P", &[], "deep-research-default", None, &[], &[])
        .unwrap();
    state
        .update_topic(
            &topic.id,
            Some(TopicStatus::Done),
            Some(Some("existing")),
            None,
        )
        .unwrap();
    let content = load_content(root.path());
    state.sync_search_index(&content.articles).unwrap();

    let result =
        delete_article_by_slug("existing", root.path(), &state, &queue).expect("delete article");
    assert_eq!(result.slug, "existing");
    assert!(Path::new(&result.trash_path).join("index.md").is_file());
    assert!(!root.path().join("content/articles/existing").exists());
    assert!(!state.is_starred("existing").unwrap());
    assert!(state.list_notes(Some("existing")).unwrap().is_empty());
    assert!(state
        .list_replies(std::slice::from_ref(&note.id))
        .unwrap()
        .is_empty());
    assert_eq!(
        state.get_topic(&topic.id).unwrap().unwrap().result_slug,
        None
    );
    assert!(state.fts_lookup("珊瑚").unwrap().is_empty());
    assert!(state.fts_lookup("鲸落").unwrap().is_empty());
}

#[test]
fn trash_delete_rejects_active_answer_job_with_conflict() {
    use knowledge_sea_lib::content::delete::delete_article_by_slug;
    use knowledge_sea_lib::domain::NoteKind;
    let root = common::setup_root();
    let (_db, state, queue) = stores_for_root(root.path());
    let note = state
        .create_note(
            "existing",
            NoteKind::Question,
            "正在回答",
            None,
            None,
            None,
            None,
            None,
        )
        .unwrap();
    queue
        .enqueue_job(
            "answer_question",
            &serde_json::json!({ "noteId": note.id }),
            "repo-qa-default",
            None,
            None,
            None,
            None,
        )
        .unwrap();

    let error = delete_article_by_slug("existing", root.path(), &state, &queue)
        .expect_err("active job must conflict");
    assert_eq!(error.status(), 409);
    assert!(root
        .path()
        .join("content/articles/existing/index.md")
        .is_file());
}

#[test]
fn trash_delete_restores_directory_when_database_cleanup_fails() {
    use knowledge_sea_lib::content::delete::delete_article_by_slug;
    use knowledge_sea_lib::domain::NoteKind;
    use knowledge_sea_lib::store::db::lock_db;
    let root = common::setup_root();
    let (db, state, queue) = stores_for_root(root.path());
    let note = state
        .create_note(
            "existing",
            NoteKind::Note,
            "必须回滚",
            None,
            None,
            None,
            None,
            None,
        )
        .unwrap();
    lock_db(&db).unwrap().execute_batch("CREATE TRIGGER fail_notes_delete BEFORE DELETE ON notes BEGIN SELECT RAISE(ABORT, 'forced delete failure'); END;").unwrap();

    let error = delete_article_by_slug("existing", root.path(), &state, &queue)
        .expect_err("forced DB failure");
    assert!(
        error.to_string().contains("forced delete failure"),
        "{error}"
    );
    assert!(
        root.path()
            .join("content/articles/existing/index.md")
            .is_file(),
        "article directory must be restored"
    );
    assert!(
        state.get_note(&note.id).unwrap().is_some(),
        "DB transaction must roll back"
    );
    let trash_entries = std::fs::read_dir(root.path().join(".data/trash"))
        .map(|mut entries| entries.next().is_some())
        .unwrap_or(false);
    assert!(
        !trash_entries,
        "restored trash directory should be moved back"
    );
}
