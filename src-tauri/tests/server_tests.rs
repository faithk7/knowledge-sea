mod common;

use common::{setup_root, write_article, write_file};
use knowledge_sea_lib::app_state::AppState;
use knowledge_sea_lib::content::blocks::extract_blocks;
use knowledge_sea_lib::server::{start_server, ServerHandle};
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

struct TestServer {
    url: String,
    root: TempDir,
    state: AppState,
    handle: ServerHandle,
}

fn prepare_root() -> TempDir {
    let root = setup_root();
    write_file(
        root.path(),
        "content/redirects.yml",
        "old-existing: existing\n",
    );
    write_file(
        root.path(),
        "dist-desktop/index.html",
        "<!doctype html><html><body>desktop shell</body></html>",
    );
    write_file(
        root.path(),
        "dist-desktop/mermaid-renderer.js",
        "console.log('renderer');\n",
    );
    write_file(
        root.path(),
        "dist-desktop/icon.svg",
        "<svg xmlns=\"http://www.w3.org/2000/svg\"/>\n",
    );
    write_file(
        root.path(),
        "dist-desktop/assets/app.js",
        "console.log('app');\n",
    );
    write_file(
        root.path(),
        "dist-desktop/media/mermaid.min.js",
        "console.log('mermaid');\n",
    );
    write_file(root.path(), "public/media/test.txt", "media body\n");
    let repo = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("repo root");
    fs::create_dir_all(root.path().join("config")).expect("config dir");
    fs::copy(
        repo.join("config/profiles.yml"),
        root.path().join("config/profiles.yml"),
    )
    .expect("copy profiles");
    fs::create_dir_all(root.path().join("scripts/publish")).expect("publish script dir");
    for script in ["md_to_ku.py", "ku_publish_verify.py", "ku_bridge.py"] {
        fs::copy(
            repo.join("scripts/publish").join(script),
            root.path().join("scripts/publish").join(script),
        )
        .expect("copy publish script");
    }
    root
}

async fn spawn_test_server() -> TestServer {
    let root = prepare_root();
    let state = AppState::open(
        root.path().to_path_buf(),
        root.path().join("dist-desktop"),
        0,
    )
    .expect("app state");
    state.sync_search_index().expect("sync search");
    let handle = start_server(state.clone(), CancellationToken::new())
        .await
        .expect("start server");
    TestServer {
        url: format!("http://{}", handle.addr),
        root,
        state,
        handle,
    }
}

async fn body_json(response: reqwest::Response) -> Value {
    response.json::<Value>().await.expect("json response")
}

async fn raw_get_status(addr: &str, path: &str) -> u16 {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut stream = tokio::net::TcpStream::connect(addr).await.expect("connect");
    stream
        .write_all(
            format!("GET {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n").as_bytes(),
        )
        .await
        .expect("write request");
    let mut response = String::new();
    stream
        .read_to_string(&mut response)
        .await
        .expect("read response");
    response
        .split_whitespace()
        .nth(1)
        .and_then(|status| status.parse().ok())
        .expect("status code")
}

fn mutation(client: &reqwest::Client, method: Method, url: String) -> reqwest::RequestBuilder {
    client
        .request(method, url)
        .header("x-knowledge-sea-mutation", "1")
}

fn write_repo_article(root: &Path, slug: &str, title: &str, repo_url: &str) {
    write_file(
        root,
        &format!("content/articles/{slug}/index.md"),
        &format!(
            "---\nslug: {slug}\ntitle: {title}\nsummary: 摘要\ntopics: [agents]\ntags: [setup]\nlanguage: zh\nstatus: published\naccess: free\npublished_at: 2026-09-15\nsource:\n  origin: generated\n  repos:\n    - {repo_url}\n  references: []\n---\n\n正文\n"
        ),
    );
}

#[cfg(unix)]
fn restore_mtime(path: &Path, modified: std::time::SystemTime) {
    use std::os::unix::ffi::OsStrExt;
    let duration = modified
        .duration_since(std::time::UNIX_EPOCH)
        .expect("mtime after epoch");
    let c_path = std::ffi::CString::new(path.as_os_str().as_bytes()).expect("path bytes");
    let time = libc::timespec {
        tv_sec: duration.as_secs() as _,
        tv_nsec: duration.subsec_nanos() as _,
    };
    let times = [time, time];
    let result = unsafe { libc::utimensat(libc::AT_FDCWD, c_path.as_ptr(), times.as_ptr(), 0) };
    assert_eq!(result, 0, "failed to restore mtime for {}", path.display());
}

#[tokio::test]
async fn read_endpoints_match_desktop_contract() {
    let server = spawn_test_server().await;
    let client = reqwest::Client::new();

    let taxonomy = client
        .get(format!("{}/api/taxonomy/", server.url))
        .send()
        .await
        .unwrap();
    assert_eq!(taxonomy.status(), StatusCode::OK);
    let taxonomy = body_json(taxonomy).await;
    assert!(taxonomy["topics"]
        .as_array()
        .unwrap()
        .iter()
        .any(|term| term["id"] == "agents"));

    let profiles = client
        .get(format!("{}/api/profiles/", server.url))
        .send()
        .await
        .unwrap();
    assert_eq!(profiles.status(), StatusCode::OK);
    assert!(
        body_json(profiles).await["profiles"]
            .as_array()
            .unwrap()
            .len()
            >= 2
    );

    let articles = client
        .get(format!("{}/api/articles/", server.url))
        .send()
        .await
        .unwrap();
    assert_eq!(articles.status(), StatusCode::OK);
    let articles = body_json(articles).await;
    assert!(articles["articles"]
        .as_array()
        .unwrap()
        .iter()
        .any(|article| article["slug"] == "existing"));
    assert!(articles["articles"]
        .as_array()
        .unwrap()
        .iter()
        .all(|article| article["starred"].is_boolean()));
    assert!(articles["articles"]
        .as_array()
        .unwrap()
        .iter()
        .all(|article| article.get("plainText").is_none()));
    assert_eq!(articles["redirects"]["old-existing"], "existing");

    let detail = client
        .get(format!("{}/api/articles/existing/", server.url))
        .send()
        .await
        .unwrap();
    assert_eq!(detail.status(), StatusCode::OK);
    let detail = body_json(detail).await;
    assert_eq!(detail["article"]["slug"], "existing");
    assert!(detail["related"].is_array());
    assert_eq!(detail["starred"], false);

    let redirect = client
        .get(format!("{}/api/articles/old-existing/", server.url))
        .send()
        .await
        .unwrap();
    assert_eq!(redirect.status(), StatusCode::OK);
    assert_eq!(body_json(redirect).await["redirect"]["to"], "existing");

    let missing = client
        .get(format!("{}/api/articles/missing/", server.url))
        .send()
        .await
        .unwrap();
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    assert_eq!(body_json(missing).await["error"], "文章不存在");

    let encoded_q = url::form_urlencoded::byte_serialize("正文".as_bytes()).collect::<String>();
    let search = client
        .get(format!(
            "{}/api/search/?q={}&topic=agents&topic=coding&tag=setup&starred=0&notes=1&page=1",
            server.url, encoded_q
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(search.status(), StatusCode::OK);
    let search = body_json(search).await;
    assert!(search["items"].is_array());
    assert!(search["pageCount"].is_number());

    let no_slash = client
        .get(format!("{}/api/articles", server.url))
        .send()
        .await
        .unwrap();
    assert_eq!(no_slash.status(), StatusCode::OK);

    server.handle.shutdown().await;
}

#[tokio::test]
async fn repeated_article_reads_hit_the_content_cache() {
    let server = spawn_test_server().await;
    for index in 0..80 {
        write_article(
            server.root.path(),
            &format!("cache-{index}"),
            &format!("缓存正文 {index}"),
        );
    }
    let client = reqwest::Client::new();
    let detail_url = format!("{}/api/articles/existing/", server.url);
    let list_url = format!("{}/api/articles/", server.url);

    let first_detail = client.get(&detail_url).send().await.unwrap();
    assert_eq!(first_detail.status(), StatusCode::OK);
    let first_detail = body_json(first_detail).await;
    let first_list = client.get(&list_url).send().await.unwrap();
    assert_eq!(first_list.status(), StatusCode::OK);
    let first_list = body_json(first_list).await;
    let cached_content = server.state.load_content().unwrap();

    let started = Instant::now();
    for _ in 0..10 {
        let detail = client.get(&detail_url).send().await.unwrap();
        assert_eq!(detail.status(), StatusCode::OK);
        assert_eq!(body_json(detail).await, first_detail);
        let list = client.get(&list_url).send().await.unwrap();
        assert_eq!(list.status(), StatusCode::OK);
        assert_eq!(body_json(list).await, first_list);
    }
    assert!(Arc::ptr_eq(
        &cached_content,
        &server.state.load_content().unwrap()
    ));
    assert!(
        started.elapsed().as_millis() < 1_000,
        "20 cached article requests took {:?}",
        started.elapsed()
    );
    server.handle.shutdown().await;
}

#[tokio::test]
async fn pulled_articles_restore_history_and_search_without_a_request() {
    let server = spawn_test_server().await;
    let root = server.root.path();
    let job = uuid::Uuid::new_v4().to_string();
    let time = "2026-01-01T00:00:00Z";
    write_article(root, "pulled", "refreshmarker");
    write_file(root, "content/results/pulled.json", &json!({
        "slug":"pulled", "title":"Pulled", "jobId":job, "topicId":uuid::Uuid::new_v4().to_string(),
        "profileId":"deep-research-default", "topicCreatedAt":time, "createdAt":time, "finishedAt":time
    }).to_string());
    tokio::time::timeout(std::time::Duration::from_secs(8), async {
        while server.state.queue.get_job(&job).unwrap().is_none() {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("background import");
    assert!(server
        .state
        .state
        .fts_lookup("refreshmarker")
        .unwrap()
        .iter()
        .any(|(_, slug)| slug == "pulled"));
    assert!(!server.state.sync_search_index().unwrap());
    server.handle.shutdown().await;
}

#[tokio::test]
async fn article_filesystem_changes_invalidate_the_content_cache() {
    let server = spawn_test_server().await;
    let client = reqwest::Client::new();
    let detail_url = format!("{}/api/articles/existing/", server.url);
    let detail = client.get(&detail_url).send().await.unwrap();
    assert_eq!(detail.status(), StatusCode::OK);
    assert_eq!(body_json(detail).await["article"]["title"], "标题 existing");

    let index_path = server
        .root
        .path()
        .join("content/articles/existing/index.md");
    let original = fs::read_to_string(&index_path).unwrap();
    let updated =
        original.replace("标题 existing", "标题 existing 已更新") + "\n长度变化的新正文\n";
    fs::write(&index_path, updated).unwrap();
    let detail = client.get(&detail_url).send().await.unwrap();
    assert_eq!(detail.status(), StatusCode::OK);
    let detail = body_json(detail).await;
    assert_eq!(detail["article"]["title"], "标题 existing 已更新");
    assert!(detail["article"]["plainText"]
        .as_str()
        .unwrap()
        .contains("长度变化的新正文"));

    write_article(server.root.path(), "newly-added", "新增正文");
    let added_url = format!("{}/api/articles/newly-added/", server.url);
    let added = client.get(&added_url).send().await.unwrap();
    assert_eq!(added.status(), StatusCode::OK);
    let list = client
        .get(format!("{}/api/articles/", server.url))
        .send()
        .await
        .unwrap();
    assert!(body_json(list).await["articles"]
        .as_array()
        .unwrap()
        .iter()
        .any(|article| article["slug"] == "newly-added"));

    fs::remove_dir_all(server.root.path().join("content/articles/newly-added")).unwrap();
    let removed = client.get(&added_url).send().await.unwrap();
    assert_eq!(removed.status(), StatusCode::NOT_FOUND);
    let list = client
        .get(format!("{}/api/articles/", server.url))
        .send()
        .await
        .unwrap();
    assert!(body_json(list).await["articles"]
        .as_array()
        .unwrap()
        .iter()
        .all(|article| article["slug"] != "newly-added"));

    server.handle.shutdown().await;
}

#[tokio::test]
async fn mutation_guard_and_json_errors_are_exact() {
    let server = spawn_test_server().await;
    let client = reqwest::Client::new();
    let response = client
        .post(format!("{}/api/articles/existing/star/", server.url))
        .json(&json!({ "starred": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(body_json(response).await["error"], "缺少本地变更请求头");

    let malformed = mutation(
        &client,
        Method::POST,
        format!("{}/api/articles/existing/star/", server.url),
    )
    .header("content-type", "application/json")
    .body("{")
    .send()
    .await
    .unwrap();
    assert_eq!(malformed.status(), StatusCode::BAD_REQUEST);
    assert_eq!(body_json(malformed).await["error"], "请求体必须是 JSON");
    server.handle.shutdown().await;
}

#[tokio::test]
async fn collections_round_trip_and_keep_empty_groups() {
    let server = spawn_test_server().await;
    let client = reqwest::Client::new();
    let url = format!("{}/api/collections/", server.url);
    let write = |method, body: Value| mutation(&client, method, url.clone()).json(&body).send();
    let list = || async { body_json(client.get(&url).send().await.unwrap()).await };
    for (input, status) in [
        (json!({"name":" "}), StatusCode::BAD_REQUEST),
        (json!({"name":"KS","slug":"missing"}), StatusCode::NOT_FOUND),
        (json!({"name":" KS "}), StatusCode::CREATED),
        (json!({"name":"ks","slug":"existing"}), StatusCode::CONFLICT),
    ] {
        assert_eq!(write(Method::POST, input).await.unwrap().status(), status);
    }
    let empty = json!({"collections":[{"name":"KS","slugs":[]}]});
    assert_eq!(list().await, empty);
    for included in [true, true, false] {
        let input = json!({"name":"KS","slug":"existing","included":included});
        assert_eq!(write(Method::PUT, input).await.unwrap().status(), StatusCode::OK);
        let slugs = if included { json!(["existing"]) } else { json!([]) };
        assert_eq!(list().await["collections"][0]["slugs"], slugs);
    }
    let input = json!({"name":"阅读","slug":"existing"});
    assert_eq!(write(Method::POST, input).await.unwrap().status(), StatusCode::CREATED);
    assert_eq!(list().await["collections"][1]["slugs"], json!(["existing"]));
    server.state.state.delete_article_data("existing").unwrap();
    assert_eq!(list().await["collections"][1]["slugs"], json!([]));
    server.handle.shutdown().await;
}

#[tokio::test]
async fn star_notes_replies_ask_promote_and_rewrite_round_trip() {
    let server = spawn_test_server().await;
    let client = reqwest::Client::new();
    let base = server.url.clone();

    for path in [
        format!("{base}/api/articles/existing/star/"),
        format!("{base}/api/articles/existing/star"),
    ] {
        let starred = mutation(&client, Method::POST, path)
            .json(&json!({ "starred": true }))
            .send()
            .await
            .unwrap();
        assert_eq!(starred.status(), StatusCode::OK);
        assert_eq!(body_json(starred).await["starred"], true);
    }
    let detail = client
        .get(format!("{base}/api/articles/existing/"))
        .send()
        .await
        .unwrap();
    assert_eq!(body_json(detail).await["starred"], true);

    let invalid = mutation(
        &client,
        Method::POST,
        format!("{base}/api/articles/existing/notes/"),
    )
    .json(&json!({ "kind": "note", "body": "bad block", "blockId": "missing" }))
    .send()
    .await
    .unwrap();
    assert_eq!(invalid.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        body_json(invalid).await["error"],
        "blockId 在当前文章中不存在，且缺少可迁移的引用文本"
    );

    let block_id = extract_blocks("正文")[0].id.clone();
    let created = mutation(
        &client,
        Method::POST,
        format!("{base}/api/articles/existing/notes/"),
    )
    .json(&json!({ "kind": "question", "body": "  这里如何实现？  ", "blockId": block_id }))
    .send()
    .await
    .unwrap();
    assert_eq!(created.status(), StatusCode::CREATED);
    let created = body_json(created).await;
    let note_id = created["note"]["id"].as_str().unwrap().to_string();
    assert_eq!(created["note"]["body"], "这里如何实现？");

    let listed = client
        .get(format!("{base}/api/articles/existing/notes/"))
        .send()
        .await
        .unwrap();
    let listed = body_json(listed).await;
    assert_eq!(listed["notes"].as_array().unwrap().len(), 1);
    assert!(listed["replies"].is_array());
    assert!(listed["repos"].is_array());

    let patched = mutation(
        &client,
        Method::PATCH,
        format!("{base}/api/notes/{note_id}/"),
    )
    .json(&json!({ "body": "更新后的问题", "status": "open" }))
    .send()
    .await
    .unwrap();
    assert_eq!(patched.status(), StatusCode::OK);
    assert_eq!(body_json(patched).await["note"]["body"], "更新后的问题");

    let reply = mutation(
        &client,
        Method::POST,
        format!("{base}/api/notes/{note_id}/replies/"),
    )
    .json(&json!({ "body": "补充上下文" }))
    .send()
    .await
    .unwrap();
    assert_eq!(reply.status(), StatusCode::CREATED);
    assert_eq!(body_json(reply).await["reply"]["author"], "user");

    let ask_url = format!("{base}/api/notes/{note_id}/ask/");
    let ask = mutation(&client, Method::POST, ask_url.clone())
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(ask.status(), StatusCode::ACCEPTED);
    assert_eq!(body_json(ask).await["deduplicated"], false);
    let ask_again = mutation(&client, Method::POST, ask_url)
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(ask_again.status(), StatusCode::OK);
    assert_eq!(body_json(ask_again).await["deduplicated"], true);

    let commentary = mutation(
        &client,
        Method::POST,
        format!("{base}/api/notes/{note_id}/commentary/"),
    )
    .json(&json!({}))
    .send()
    .await
    .unwrap();
    assert_eq!(commentary.status(), StatusCode::ACCEPTED);
    let commentary_body = body_json(commentary).await;
    let commentary_payload: Value = serde_json::from_str(
        commentary_body["job"]["payloadJson"].as_str().unwrap(),
    )
    .unwrap();
    assert_eq!(commentary_payload["mode"], "code_commentary");

    let promote_url = format!("{base}/api/notes/{note_id}/promote/");
    let promote = mutation(&client, Method::POST, promote_url.clone())
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(promote.status(), StatusCode::ACCEPTED);
    let promote_body = body_json(promote).await;
    assert!(promote_body["topic"]["id"].is_string());
    assert_eq!(promote_body["deduplicated"], false);
    let promote_again = mutation(&client, Method::POST, promote_url)
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(promote_again.status(), StatusCode::OK);
    assert_eq!(body_json(promote_again).await["deduplicated"], true);

    let rewrite_job = client
        .get(format!("{base}/api/articles/existing/rewrite/"))
        .send()
        .await
        .unwrap();
    assert_eq!(body_json(rewrite_job).await["job"], Value::Null);

    let invalid_notes_rewrite = mutation(
        &client,
        Method::POST,
        format!("{base}/api/articles/existing/rewrite/"),
    )
    .json(&json!({ "noteIds": ["missing-note"] }))
    .send()
    .await
    .unwrap();
    assert_eq!(invalid_notes_rewrite.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        body_json(invalid_notes_rewrite).await["error"],
        "所选笔记或问答不可用，请重新选择或取消选择"
    );

    let rewrite_url = format!("{base}/api/articles/existing/rewrite/");
    let rewrite = mutation(&client, Method::POST, rewrite_url.clone())
        .json(&json!({ "clearNotes": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(rewrite.status(), StatusCode::ACCEPTED);
    let rewrite_body = body_json(rewrite).await;
    assert_eq!(rewrite_body["deduplicated"], false);
    let rewrite_job_id = rewrite_body["job"]["id"].as_str().unwrap();
    let rewrite_detail = client
        .get(format!("{base}/api/jobs/{rewrite_job_id}/"))
        .send()
        .await
        .unwrap();
    assert_eq!(rewrite_detail.status(), StatusCode::OK);
    let rewrite_detail = body_json(rewrite_detail).await;
    let rewrite_payload: Value =
        serde_json::from_str(rewrite_detail["job"]["payloadJson"].as_str().unwrap()).unwrap();
    assert_eq!(rewrite_payload["instruction"], "");
    assert_eq!(rewrite_payload["noteIds"], json!([]));
    assert_eq!(rewrite_payload["clearNotes"], true);
    let rewrite_again = mutation(&client, Method::POST, rewrite_url)
        .json(&json!({ "instruction": "精简表达" }))
        .send()
        .await
        .unwrap();
    assert_eq!(rewrite_again.status(), StatusCode::OK);
    assert_eq!(body_json(rewrite_again).await["deduplicated"], true);

    let deleted = mutation(
        &client,
        Method::DELETE,
        format!("{base}/api/notes/{note_id}/"),
    )
    .send()
    .await
    .unwrap();
    assert_eq!(deleted.status(), StatusCode::NO_CONTENT);
    let deleted_again = mutation(
        &client,
        Method::DELETE,
        format!("{base}/api/notes/{note_id}/"),
    )
    .send()
    .await
    .unwrap();
    assert_eq!(deleted_again.status(), StatusCode::NOT_FOUND);

    server.handle.shutdown().await;
}

#[tokio::test]
async fn reanchor_accepts_only_a_unique_current_match_without_mutating_quote() {
    let server = spawn_test_server().await;
    let client = reqwest::Client::new();
    let base = server.url.clone();
    let created = mutation(
        &client,
        Method::POST,
        format!("{base}/api/articles/existing/notes/"),
    )
    .json(&json!({
        "kind": "note",
        "body": "旧版本划线",
        "blockId": "stale-block",
        "quoteExact": "目标片段",
        "quoteRaw": "目标片段",
        "snippetKind": "paragraph"
    }))
    .send()
    .await
    .unwrap();
    assert_eq!(created.status(), StatusCode::CREATED);
    let created = body_json(created).await;
    let note_id = created["note"]["id"].as_str().unwrap();
    assert_eq!(created["note"]["quoteRaw"], "目标片段");
    assert_eq!(created["note"]["anchorArticleUpdatedAt"], "2026-09-15T00:00:00.000Z");

    let missing = mutation(
        &client,
        Method::POST,
        format!("{base}/api/notes/{note_id}/reanchor/"),
    )
    .json(&json!({}))
    .send()
    .await
    .unwrap();
    assert_eq!(missing.status(), StatusCode::CONFLICT);

    write_file(
        server.root.path(),
        "content/articles/existing/index.md",
        &common::article_markdown(
            "existing",
            "已有文章",
            "## 新章节\n\nbefore 目标片段 after",
            "2026-09-15",
            Some("2026-09-20"),
        ),
    );
    let unique = mutation(
        &client,
        Method::POST,
        format!("{base}/api/notes/{note_id}/reanchor/"),
    )
    .json(&json!({}))
    .send()
    .await
    .unwrap();
    assert_eq!(unique.status(), StatusCode::OK);
    let unique_body = body_json(unique).await;
    assert_ne!(unique_body["note"]["blockId"], "stale-block");
    assert_eq!(unique_body["note"]["anchorSection"], "新章节");
    assert_eq!(unique_body["note"]["anchorArticleUpdatedAt"], "2026-09-20T00:00:00.000Z");
    assert_eq!(unique_body["note"]["quoteExact"], "目标片段");
    assert_eq!(unique_body["note"]["quoteRaw"], "目标片段");

    write_file(
        server.root.path(),
        "content/articles/existing/index.md",
        &common::article_markdown(
            "existing",
            "已有文章",
            "目标片段\n\n目标片段",
            "2026-09-15",
            Some("2026-09-21"),
        ),
    );
    let ambiguous = mutation(
        &client,
        Method::POST,
        format!("{base}/api/notes/{note_id}/reanchor/"),
    )
    .json(&json!({}))
    .send()
    .await
    .unwrap();
    assert_eq!(ambiguous.status(), StatusCode::CONFLICT);
    server.handle.shutdown().await;
}

#[tokio::test]
async fn duplicate_github_repo_generation_is_rejected_but_terminal_jobs_can_be_retried() {
    let server = spawn_test_server().await;
    let client = reqwest::Client::new();
    let base = server.url.clone();
    write_repo_article(
        server.root.path(),
        "existing",
        "已有仓库文章",
        "https://github.com/Owner/Repo/tree/main",
    );

    let article_conflict = mutation(&client, Method::POST, format!("{base}/api/topics/"))
        .json(&json!({ "title": "换个题目", "prompt": "换个要求", "repos": ["https://www.github.com/owner/repo.git/"] }))
        .send()
        .await
        .unwrap();
    assert_eq!(article_conflict.status(), StatusCode::CONFLICT);
    let body = body_json(article_conflict).await;
    assert_eq!(
        body["error"],
        "仓库 owner/repo 已生成文章《已有仓库文章》，请直接阅读或使用改写功能"
    );
    assert_eq!(body["duplicateRepo"], "https://github.com/owner/repo");
    assert_eq!(body["existingArticle"]["slug"], "existing");
    assert_eq!(body["existingArticle"]["title"], "已有仓库文章");

    fs::remove_dir_all(server.root.path().join("content/articles/existing")).unwrap();
    let first_input = json!({ "repos": ["https://github.com/Owner/Repo", "github.com/owner/repo.git"] });
    let first = mutation(&client, Method::POST, format!("{base}/api/topics/"))
        .json(&first_input)
        .send()
        .await
        .unwrap();
    assert_eq!(first.status(), StatusCode::ACCEPTED);
    let first_body = body_json(first).await;
    assert_eq!(
        first_body["topic"]["repos"],
        json!(["https://github.com/owner/repo"])
    );
    let prompt = first_body["topic"]["prompt"].as_str().unwrap();
    assert!(prompt.contains("## 系统全景"));
    assert!(prompt.contains("## 核心组件逐一拆解"));
    assert!(prompt.contains("简体中文注释"));
    assert!(prompt.contains("UML 时序图"));
    assert!(prompt.contains("设计与实践"));
    assert!(prompt.contains("只列「### 相关高星 GitHub 仓库」和「### 相关深度文章与官方资料」两组"));
    assert!(!prompt.contains("### 目标仓库与核心源码"));
    let first_job_id = first_body["job"]["id"].as_str().unwrap().to_string();

    let exact_repeat = mutation(&client, Method::POST, format!("{base}/api/topics/"))
        .json(&first_input)
        .send()
        .await
        .unwrap();
    assert_eq!(exact_repeat.status(), StatusCode::OK);
    assert_eq!(body_json(exact_repeat).await["deduplicated"], true);

    let job_conflict = mutation(&client, Method::POST, format!("{base}/api/topics/"))
        .json(&json!({ "title": "不同主题", "prompt": "不同要求", "repos": ["http://www.github.com/owner/repo/tree/main?x=1#readme"] }))
        .send()
        .await
        .unwrap();
    assert_eq!(job_conflict.status(), StatusCode::CONFLICT);
    let body = body_json(job_conflict).await;
    assert_eq!(body["duplicateRepo"], "https://github.com/owner/repo");
    assert_eq!(body["existingJob"]["id"], first_job_id);
    assert_eq!(body["existingJob"]["status"], "queued");

    let claimed = server
        .state
        .queue
        .claim_next("test-worker", None)
        .unwrap()
        .unwrap();
    assert!(server
        .state
        .queue
        .finish_failed(&claimed.id, "test-worker", "模拟失败")
        .unwrap());
    let after_failure = mutation(&client, Method::POST, format!("{base}/api/topics/"))
        .json(&json!({ "title": "失败后重试", "prompt": "不同要求", "repos": ["https://github.com/ORG/REPO.git"] }))
        .send()
        .await
        .unwrap();
    assert_eq!(after_failure.status(), StatusCode::ACCEPTED);
    let retry_job_id = body_json(after_failure).await["job"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(server
        .state
        .queue
        .cancel_job(&retry_job_id)
        .unwrap()
        .is_some());
    let after_cancel = mutation(&client, Method::POST, format!("{base}/api/topics/"))
        .json(&json!({ "title": "取消后重试", "prompt": "另一要求", "repos": ["https://github.com/owner/repo"] }))
        .send()
        .await
        .unwrap();
    assert_eq!(after_cancel.status(), StatusCode::ACCEPTED);

    server.handle.shutdown().await;
}

#[tokio::test]
async fn backlog_duplicate_and_enqueue_repo_conflicts_are_rejected() {
    let server = spawn_test_server().await;
    let client = reqwest::Client::new();
    let base = server.url.clone();

    let backlog = mutation(&client, Method::POST, format!("{base}/api/topics/"))
        .json(&json!({ "title": "待研究仓库", "prompt": "要求", "enqueue": false, "repos": ["https://github.com/Owner/Repo/"] }))
        .send()
        .await
        .unwrap();
    assert_eq!(backlog.status(), StatusCode::CREATED);
    let backlog = body_json(backlog).await;
    let backlog_id = backlog["topic"]["id"].as_str().unwrap().to_string();

    let duplicate_backlog = mutation(&client, Method::POST, format!("{base}/api/topics/"))
        .json(&json!({ "title": "另一个主题", "prompt": "另一个要求", "enqueue": false, "repos": ["www.github.com/owner/repo.git"] }))
        .send()
        .await
        .unwrap();
    assert_eq!(duplicate_backlog.status(), StatusCode::CONFLICT);
    let body = body_json(duplicate_backlog).await;
    assert_eq!(body["duplicateRepo"], "https://github.com/owner/repo");
    assert_eq!(body["existingTopic"]["id"], backlog_id);

    let direct = mutation(&client, Method::POST, format!("{base}/api/topics/"))
        .json(&json!({ "title": "直接生成", "prompt": "不同要求", "repos": ["https://github.com/OWNER/repo.git"] }))
        .send()
        .await
        .unwrap();
    assert_eq!(direct.status(), StatusCode::ACCEPTED);
    let direct_body = body_json(direct).await;
    let direct_job_id = direct_body["job"]["id"].as_str().unwrap().to_string();

    let enqueue = mutation(
        &client,
        Method::POST,
        format!("{base}/api/topics/{backlog_id}/enqueue/"),
    )
    .json(&json!({}))
    .send()
    .await
    .unwrap();
    assert_eq!(enqueue.status(), StatusCode::CONFLICT);
    let body = body_json(enqueue).await;
    assert_eq!(body["duplicateRepo"], "https://github.com/owner/repo");
    assert_eq!(body["existingJob"]["id"], direct_job_id);
    assert_eq!(body["existingJob"]["status"], "queued");
    let topic = server.state.state.get_topic(&backlog_id).unwrap().unwrap();
    assert_eq!(topic.status, knowledge_sea_lib::domain::TopicStatus::Backlog);

    let article_backlog = mutation(&client, Method::POST, format!("{base}/api/topics/"))
        .json(&json!({ "title": "文章仓库待研究", "prompt": "要求", "enqueue": false, "repos": ["https://github.com/example/other"] }))
        .send()
        .await
        .unwrap();
    assert_eq!(article_backlog.status(), StatusCode::CREATED);
    let article_backlog = body_json(article_backlog).await;
    let article_backlog_id = article_backlog["topic"]["id"].as_str().unwrap().to_string();
    write_repo_article(
        server.root.path(),
        "repo-article",
        "仓库已写",
        "https://github.com/EXAMPLE/other.git",
    );
    let enqueue = mutation(
        &client,
        Method::POST,
        format!("{base}/api/topics/{article_backlog_id}/enqueue/"),
    )
    .json(&json!({}))
    .send()
    .await
    .unwrap();
    assert_eq!(enqueue.status(), StatusCode::CONFLICT);
    let body = body_json(enqueue).await;
    assert_eq!(body["duplicateRepo"], "https://github.com/example/other");
    assert_eq!(body["existingArticle"]["slug"], "repo-article");
    assert_eq!(body["existingArticle"]["title"], "仓库已写");

    server.handle.shutdown().await;
}

#[tokio::test]
async fn topics_jobs_and_actions_round_trip() {
    let server = spawn_test_server().await;
    let client = reqwest::Client::new();
    let base = server.url.clone();

    let backlog = mutation(&client, Method::POST, format!("{base}/api/topics/"))
        .json(&json!({ "title": "研究任务", "prompt": "分析机制", "enqueue": false, "suggestedTopics": ["agents"], "suggestedTags": ["setup"] }))
        .send()
        .await
        .unwrap();
    assert_eq!(backlog.status(), StatusCode::CREATED);
    let backlog = body_json(backlog).await;
    assert_eq!(backlog["job"], Value::Null);
    let topic_id = backlog["topic"]["id"].as_str().unwrap().to_string();

    let enqueued = mutation(
        &client,
        Method::POST,
        format!("{base}/api/topics/{topic_id}/enqueue/"),
    )
    .json(&json!({}))
    .send()
    .await
    .unwrap();
    assert_eq!(enqueued.status(), StatusCode::ACCEPTED);
    let enqueued = body_json(enqueued).await;
    assert_eq!(enqueued["deduplicated"], false);
    let job_id = enqueued["job"]["id"].as_str().unwrap().to_string();

    let invalid_enqueue = mutation(
        &client,
        Method::POST,
        format!("{base}/api/topics/{topic_id}/enqueue/"),
    )
    .json(&json!({}))
    .send()
    .await
    .unwrap();
    assert_eq!(invalid_enqueue.status(), StatusCode::CONFLICT);

    let direct_input = json!({ "title": "直接入队", "prompt": "直接研究", "enqueue": true });
    let direct = mutation(&client, Method::POST, format!("{base}/api/topics/"))
        .json(&direct_input)
        .send()
        .await
        .unwrap();
    assert_eq!(direct.status(), StatusCode::ACCEPTED);
    let direct_again = mutation(&client, Method::POST, format!("{base}/api/topics/"))
        .json(&direct_input)
        .send()
        .await
        .unwrap();
    assert_eq!(direct_again.status(), StatusCode::OK);
    assert_eq!(body_json(direct_again).await["deduplicated"], true);

    let topics = client
        .get(format!("{base}/api/topics/"))
        .send()
        .await
        .unwrap();
    assert_eq!(topics.status(), StatusCode::OK);
    let topics = body_json(topics).await;
    assert!(topics["topics"].as_array().unwrap().len() >= 2);
    assert!(topics["jobs"].as_array().unwrap().len() >= 2);

    let jobs = client
        .get(format!("{base}/api/jobs/"))
        .send()
        .await
        .unwrap();
    assert_eq!(jobs.status(), StatusCode::OK);
    assert!(body_json(jobs).await["jobs"].as_array().unwrap().len() >= 2);

    let detail = client
        .get(format!("{base}/api/jobs/{job_id}/"))
        .send()
        .await
        .unwrap();
    assert_eq!(detail.status(), StatusCode::OK);
    let detail = body_json(detail).await;
    assert_eq!(detail["job"]["id"], job_id);
    assert!(detail["logs"].is_array());

    for action in ["up", "down"] {
        let response = mutation(&client, Method::POST, format!("{base}/api/jobs/{job_id}/"))
            .json(&json!({ "action": action }))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
    }

    let retry_while_queued = mutation(&client, Method::POST, format!("{base}/api/jobs/{job_id}/"))
        .json(&json!({ "action": "retry" }))
        .send()
        .await
        .unwrap();
    assert_eq!(retry_while_queued.status(), StatusCode::CONFLICT);

    let cancelled = mutation(&client, Method::POST, format!("{base}/api/jobs/{job_id}/"))
        .json(&json!({ "action": "cancel" }))
        .send()
        .await
        .unwrap();
    assert_eq!(cancelled.status(), StatusCode::OK);
    assert_eq!(body_json(cancelled).await["job"]["status"], "cancelled");

    let cancel_again = mutation(&client, Method::POST, format!("{base}/api/jobs/{job_id}/"))
        .json(&json!({ "action": "cancel" }))
        .send()
        .await
        .unwrap();
    assert_eq!(cancel_again.status(), StatusCode::CONFLICT);

    let retried = mutation(&client, Method::POST, format!("{base}/api/jobs/{job_id}/"))
        .json(&json!({ "action": "retry", "prompt": "换一种研究角度" }))
        .send()
        .await
        .unwrap();
    assert_eq!(retried.status(), StatusCode::OK);
    assert_eq!(body_json(retried).await["job"]["status"], "queued");
    let topic = server.state.state.get_topic(&topic_id).unwrap().unwrap();
    assert_eq!(topic.status, knowledge_sea_lib::domain::TopicStatus::Queued);
    assert_eq!(topic.latest_job_id.as_deref(), Some(job_id.as_str()));

    for (action, expected) in [
        ("delete", StatusCode::CONFLICT),
        ("cancel", StatusCode::OK),
        ("delete", StatusCode::OK),
        ("delete", StatusCode::NOT_FOUND),
    ] {
        let response = mutation(&client, Method::POST, format!("{base}/api/jobs/{job_id}/"))
            .json(&json!({ "action": action }))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), expected);
    }

    let missing = client
        .get(format!("{base}/api/jobs/missing/"))
        .send()
        .await
        .unwrap();
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);

    server.handle.shutdown().await;
}

#[tokio::test]
async fn delete_article_prunes_warm_content_cache_and_search_index() {
    let server = spawn_test_server().await;
    write_article(server.root.path(), "delete-me", "待删除正文");
    let client = reqwest::Client::new();
    let list_url = format!("{}/api/articles/", server.url);

    let warmed = client.get(&list_url).send().await.unwrap();
    assert_eq!(warmed.status(), StatusCode::OK);
    let warmed = body_json(warmed).await;
    for slug in ["existing", "delete-me"] {
        assert!(warmed["articles"]
            .as_array()
            .unwrap()
            .iter()
            .any(|article| article["slug"] == slug));
    }
    let warm_search = client
        .get(format!("{}/api/search/", server.url))
        .send()
        .await
        .unwrap();
    assert_eq!(warm_search.status(), StatusCode::OK);

    let deleted = mutation(
        &client,
        Method::DELETE,
        format!("{}/api/articles/delete-me/", server.url),
    )
    .send()
    .await
    .unwrap();
    assert_eq!(deleted.status(), StatusCode::OK);

    #[cfg(unix)]
    {
        let survivor_path = server
            .root
            .path()
            .join("content/articles/existing/index.md");
        let original = fs::read_to_string(&survivor_path).unwrap();
        let modified = fs::metadata(&survivor_path).unwrap().modified().unwrap();
        fs::write(&survivor_path, "x".repeat(original.len())).unwrap();
        restore_mtime(&survivor_path, modified);
    }

    let list = client.get(&list_url).send().await.unwrap();
    assert_eq!(list.status(), StatusCode::OK);
    let list = body_json(list).await;
    let articles = list["articles"].as_array().unwrap();
    assert!(articles.iter().any(|article| article["slug"] == "existing"));
    assert!(articles
        .iter()
        .all(|article| article["slug"] != "delete-me"));

    let deleted_q =
        url::form_urlencoded::byte_serialize("摘要 delete-me".as_bytes()).collect::<String>();
    let deleted_search = client
        .get(format!("{}/api/search/?q={deleted_q}", server.url))
        .send()
        .await
        .unwrap();
    assert_eq!(deleted_search.status(), StatusCode::OK);
    let deleted_search = body_json(deleted_search).await;
    assert_eq!(deleted_search["total"], 0);
    assert_eq!(deleted_search["items"].as_array().unwrap().len(), 0);

    let survivor_q =
        url::form_urlencoded::byte_serialize("摘要 existing".as_bytes()).collect::<String>();
    let survivor_search = client
        .get(format!("{}/api/search/?q={survivor_q}", server.url))
        .send()
        .await
        .unwrap();
    assert_eq!(survivor_search.status(), StatusCode::OK);
    let survivor_search = body_json(survivor_search).await;
    assert_eq!(survivor_search["total"], 1);
    assert_eq!(survivor_search["items"][0]["slug"], "existing");

    server.handle.shutdown().await;
}

#[tokio::test]
async fn server_survives_stale_internal_link_after_linked_article_is_deleted() {
    let server = spawn_test_server().await;
    common::write_file(
        server.root.path(),
        "content/articles/target-doc/index.md",
        &common::article_markdown("target-doc", "目标文章", "正文。", "2026-09-14", None),
    );
    common::write_file(
        server.root.path(),
        "content/articles/linking-doc/index.md",
        &common::article_markdown(
            "linking-doc",
            "引用文章",
            "参考 [目标文章](/articles/target-doc/)。",
            "2026-09-16",
            None,
        ),
    );

    let client = reqwest::Client::new();
    let deleted = mutation(
        &client,
        Method::DELETE,
        format!("{}/api/articles/target-doc/", server.url),
    )
    .send()
    .await
    .unwrap();
    assert_eq!(deleted.status(), StatusCode::OK);

    // Simulate a cold app restart by clearing cache and calling sync_search_index + GET /api/articles/.
    server.state.invalidate_content_cache();
    server
        .state
        .sync_search_index()
        .expect("cold restart sync should tolerate stale cross-article links");

    let list = client
        .get(format!("{}/api/articles/", server.url))
        .send()
        .await
        .unwrap();
    assert_eq!(list.status(), StatusCode::OK);
    let body = body_json(list).await;
    let articles = body["articles"].as_array().unwrap();
    assert!(articles
        .iter()
        .any(|article| article["slug"] == "linking-doc"));
    assert!(articles
        .iter()
        .all(|article| article["slug"] != "target-doc"));

    server.handle.shutdown().await;
}

#[tokio::test]
async fn delete_article_moves_it_to_trash() {
    let server = spawn_test_server().await;
    let client = reqwest::Client::new();
    let deleted = mutation(
        &client,
        Method::DELETE,
        format!("{}/api/articles/existing/", server.url),
    )
    .send()
    .await
    .unwrap();
    assert_eq!(deleted.status(), StatusCode::OK);
    let body = body_json(deleted).await;
    assert_eq!(body["deleted"], true);
    assert_eq!(body["slug"], "existing");
    let trash_path = body["trashPath"].as_str().unwrap().to_string();
    assert!(Path::new(&trash_path).exists());
    assert!(!server
        .root
        .path()
        .join("content/articles/existing")
        .exists());

    let missing = mutation(
        &client,
        Method::DELETE,
        format!("{}/api/articles/existing/", server.url),
    )
    .send()
    .await
    .unwrap();
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    server.handle.shutdown().await;
}

#[tokio::test]
async fn api_404_spa_media_and_static_assets_are_served_safely() {
    let server = spawn_test_server().await;
    let client = reqwest::Client::new();

    let unknown = client
        .get(format!("{}/api/missing/", server.url))
        .send()
        .await
        .unwrap();
    assert_eq!(unknown.status(), StatusCode::NOT_FOUND);
    assert_eq!(
        unknown
            .headers()
            .get("content-type")
            .unwrap()
            .to_str()
            .unwrap(),
        "application/json"
    );
    assert_eq!(body_json(unknown).await["error"], "接口不存在");

    let spa = client
        .get(format!("{}/articles/some-slug/", server.url))
        .send()
        .await
        .unwrap();
    assert_eq!(spa.status(), StatusCode::OK);
    assert_eq!(
        spa.headers().get("content-type").unwrap().to_str().unwrap(),
        "text/html; charset=utf-8"
    );
    assert!(spa.text().await.unwrap().contains("desktop shell"));

    let addr = server.url.trim_start_matches("http://").to_string();
    for path in [
        "/media/../taxonomy.yml",
        "/media/%2e%2e/taxonomy.yml",
        "/media/nested/..\\taxonomy.yml",
    ] {
        let status = raw_get_status(&addr, path).await;
        assert!(matches!(status, 400 | 404), "{path} returned {status}");
    }

    let media = client
        .get(format!("{}/media/test.txt", server.url))
        .send()
        .await
        .unwrap();
    assert_eq!(media.status(), StatusCode::OK);
    assert_eq!(media.text().await.unwrap(), "media body\n");

    let mermaid = client
        .get(format!("{}/media/mermaid.min.js", server.url))
        .send()
        .await
        .unwrap();
    assert_eq!(mermaid.status(), StatusCode::OK);
    assert!(mermaid.text().await.unwrap().contains("mermaid"));

    let renderer = client
        .get(format!("{}/mermaid-renderer.js", server.url))
        .send()
        .await
        .unwrap();
    assert_eq!(renderer.status(), StatusCode::OK);
    assert!(renderer.headers()["content-type"]
        .to_str()
        .unwrap()
        .contains("javascript"));

    let icon = client
        .get(format!("{}/icon.svg", server.url))
        .send()
        .await
        .unwrap();
    assert_eq!(icon.status(), StatusCode::OK);
    assert_eq!(
        icon.headers()["content-type"].to_str().unwrap(),
        "image/svg+xml"
    );

    let asset = client
        .get(format!("{}/assets/app.js", server.url))
        .send()
        .await
        .unwrap();
    assert_eq!(asset.status(), StatusCode::OK);
    assert!(asset.text().await.unwrap().contains("app"));

    server.handle.shutdown().await;
}

#[tokio::test]
async fn export_publish_settings_targets_preflight_and_enqueue_contract() {
    let server = spawn_test_server().await;
    let client = reqwest::Client::new();

    let export_targets = client
        .get(format!("{}/api/export-targets/", server.url))
        .send()
        .await
        .unwrap();
    assert_eq!(export_targets.status(), StatusCode::OK);
    let export_targets = body_json(export_targets).await;
    let target_ids = export_targets["targets"].as_array().unwrap().iter()
        .filter_map(|target| target["id"].as_str())
        .collect::<Vec<_>>();
    assert!(target_ids.contains(&"wechat-mp"));
    assert!(target_ids.contains(&"x-article"));
    assert!(target_ids.contains(&"baidu-ku"));
    let x_target = export_targets["targets"].as_array().unwrap().iter()
        .find(|target| target["id"] == "x-article")
        .expect("x-article target");
    assert_eq!(x_target["label"], "X Articles");
    assert_eq!(x_target["modes"], json!(["copy-html", "download-html"]));
    assert_eq!(x_target["writesRemote"], false);
    assert_eq!(x_target["usesCredentials"], false);

    let forbidden = client
        .put(format!("{}/api/publish-settings/", server.url))
        .json(&json!({"settings":{"uuapUsername":"alice"}}))
        .send()
        .await
        .unwrap();
    assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);

    let secret = mutation(&client, Method::PUT, format!("{}/api/publish-settings/", server.url))
        .json(&json!({"settings":{"token":"do-not-store"}}))
        .send()
        .await
        .unwrap();
    assert_eq!(secret.status(), StatusCode::BAD_REQUEST);

    let saved = mutation(&client, Method::PUT, format!("{}/api/publish-settings/", server.url))
        .json(&json!({"settings":{"uuapUsername":"alice","baidu_ku":{"default_repo_id":"repo1","ku_bin_path":"/missing/ku"}}}))
        .send()
        .await
        .unwrap();
    assert_eq!(saved.status(), StatusCode::OK);
    let settings = body_json(saved).await;
    assert_eq!(settings["settings"]["uuapUsername"], "alice");
    assert_eq!(settings["settings"]["kuRepoId"], "repo1");
    assert_eq!(settings["settings"]["kuBinPath"], "/missing/ku");

    let target = mutation(&client, Method::PUT, format!("{}/api/articles/existing/publish-targets/baidu-ku/", server.url))
        .json(&json!({"remoteId":"doc1","remoteUrl":"https://ku/doc1","repoId":"repo1","lastPayloadHash":"hash"}))
        .send()
        .await
        .unwrap();
    assert_eq!(target.status(), StatusCode::OK);
    let targets = client
        .get(format!("{}/api/articles/existing/publish-targets/", server.url))
        .send()
        .await
        .unwrap();
    assert_eq!(targets.status(), StatusCode::OK);
    assert_eq!(body_json(targets).await["targets"][0]["remoteId"], "doc1");

    let png = base64_decode_test_png();
    fs::create_dir_all(server.root.path().join("content/articles/existing/assets")).unwrap();
    fs::write(server.root.path().join("content/articles/existing/assets/tiny.png"), png).unwrap();
    write_file(
        server.root.path(),
        "content/articles/existing/index.md",
        "---\nslug: existing\ntitle: 已有文章\nsummary: 摘要\ntopics: [agents]\ntags: [setup]\nlanguage: zh\nstatus: published\naccess: free\npublished_at: 2026-09-15\n---\n\n![图](assets/tiny.png)\n\n```mermaid\ngraph TD; A-->B\n```\n",
    );
    let export = mutation(&client, Method::POST, format!("{}/api/articles/existing/export/wechat-mp/prepare/", server.url))
        .json(&json!({"slug":"existing"}))
        .send()
        .await
        .unwrap();
    assert_eq!(export.status(), StatusCode::OK);
    let export = body_json(export).await;
    assert!(export["document"]["assets"]["assets/tiny.png"].as_str().unwrap().starts_with("data:image/png;base64,"));
    assert_eq!(export["mermaidBlocks"].as_array().unwrap().len(), 1);

    let x_export = mutation(&client, Method::POST, format!("{}/api/articles/existing/export/x-article/prepare/", server.url))
        .json(&json!({"slug":"existing"}))
        .send()
        .await
        .unwrap();
    assert_eq!(x_export.status(), StatusCode::OK);
    let x_export = body_json(x_export).await;
    assert!(x_export["document"]["assets"]["assets/tiny.png"].as_str().unwrap().starts_with("data:image/png;base64,"));
    assert_eq!(x_export["document"]["markdown"], export["document"]["markdown"]);
    assert_eq!(x_export["mermaidBlocks"].as_array().unwrap().len(), 1);

    let traversal = mutation(&client, Method::POST, format!("{}/api/articles/existing/export/wechat-mp/prepare/", server.url))
        .json(&json!({"slug":"existing"}))
        .send()
        .await
        .unwrap();
    assert_eq!(traversal.status(), StatusCode::OK, "valid asset baseline");

    let preflight = mutation(&client, Method::POST, format!("{}/api/articles/existing/publish/baidu-ku/preflight/", server.url))
        .json(&json!({"mode":"update","docId":"doc1","username":"alice","kuBinPath":server.root.path().join("missing-ku")}))
        .send()
        .await
        .unwrap();
    assert_eq!(preflight.status(), StatusCode::OK);
    let preflight = body_json(preflight).await;
    assert_eq!(preflight["ok"], true);
    assert_eq!(preflight["capabilities"]["python3"], true);
    assert_eq!(preflight["capabilities"]["kuCli"], false);
    assert_eq!(preflight["canPublish"], false);
    assert!(preflight["warnings"].as_array().unwrap().iter().any(|v| v.as_str().unwrap().contains("未找到 ku CLI")));

    let publish = mutation(&client, Method::POST, format!("{}/api/articles/existing/publish/baidu-ku/", server.url))
        .json(&json!({"mode":"update","docId":"doc1","username":"alice","kuBinPath":server.root.path().join("missing-ku")}))
        .send()
        .await
        .unwrap();
    assert_eq!(publish.status(), StatusCode::ACCEPTED);
    let publish = body_json(publish).await;
    assert_eq!(publish["job"]["type"], "publish_baidu_ku");
    assert_eq!(publish["job"]["profileId"], "ku-publish-default");
}

fn base64_decode_test_png() -> Vec<u8> {
    // 1x1 transparent PNG, expanded manually to avoid a test dependency.
    vec![
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
        0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
        0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x62, 0xfc, 0xcf, 0xc0, 0x50,
        0x0f, 0x00, 0x04, 0x85, 0x01, 0x80, 0x84, 0xa9, 0x8c, 0x21, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45,
        0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ]
}
