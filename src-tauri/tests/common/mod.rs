#![allow(dead_code)]

use knowledge_sea_lib::domain::{Article, ArticleMeta, Language};
use std::fs;
use std::path::{Path, PathBuf};
use tempfile::TempDir;

pub fn write_file(root: &Path, rel: &str, content: &str) {
    let path = root.join(rel);
    fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
    fs::write(path, content).expect("write");
}

pub fn write_taxonomy(root: &Path) {
    write_file(root, "content/taxonomy.yml", "topics:\n  - {id: agents, label: Agent}\n  - {id: coding, label: Coding}\ntags:\n  - {id: setup, label: 安装}\n  - {id: review, label: 评审}\n");
}

pub fn article_markdown(
    slug: &str,
    title: &str,
    body: &str,
    published_at: &str,
    updated_at: Option<&str>,
) -> String {
    format!(
        "---\nslug: {slug}\ntitle: {title}\nsummary: 摘要 {slug}\ntopics: [agents]\ntags: [setup]\nlanguage: zh\nstatus: published\naccess: free\npublished_at: {published_at}\n{}---\n\n{body}\n",
        updated_at.map(|v| format!("updated_at: {v}\n")).unwrap_or_default()
    )
}

pub fn write_article(root: &Path, slug: &str, body: &str) {
    write_file(
        root,
        &format!("content/articles/{slug}/index.md"),
        &article_markdown(slug, &format!("标题 {slug}"), body, "2026-09-15", None),
    );
}

pub fn setup_root() -> TempDir {
    let root = tempfile::tempdir().expect("tempdir");
    write_taxonomy(root.path());
    write_article(root.path(), "existing", "正文");
    root
}

pub fn meta(slug: &str, published_at: &str, updated_at: Option<&str>) -> ArticleMeta {
    ArticleMeta {
        slug: slug.into(),
        title: slug.into(),
        summary: String::new(),
        topics: vec!["agents".into()],
        tags: vec![],
        language: Language::Zh,
        published_at: published_at.into(),
        recommended: false,
        related: vec![],
        updated_at: updated_at.map(str::to_string),
        source: None,
        starred: None,
        plain_text: None,
    }
}

pub fn article(slug: &str, text: &str) -> Article {
    Article {
        slug: slug.into(),
        title: slug.into(),
        summary: String::new(),
        topics: vec!["agents".into()],
        tags: vec![],
        language: Language::Zh,
        published_at: "2026-01-01".into(),
        recommended: false,
        related: vec![],
        updated_at: None,
        source: None,
        html: String::new(),
        markdown: text.into(),
        plain_text: text.into(),
        headings: vec![],
    }
}

pub fn copy_real_db(destination: &Path) -> PathBuf {
    let target = destination.join("knowledge-sea.db");
    let source = rusqlite::Connection::open_with_flags(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("repo root")
            .join(".data/knowledge-sea.db"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .expect("open real db read-only");
    source
        .execute("VACUUM INTO ?1", [target.to_string_lossy().to_string()])
        .expect("copy db");
    target
}
