use crate::domain::{
    Article, DomainError, DomainResult, Note, NoteKind, NoteReply, NoteStatus, PublishTargetRecord,
    ReplyAuthor, SnippetKind, Topic, TopicStatus,
};
use crate::store::db::{lock_db, now_iso, SharedDb};
use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

fn enum_from<T: serde::de::DeserializeOwned>(value: String) -> T {
    serde_json::from_value(serde_json::Value::String(value)).expect("database enum value")
}

fn enum_code<T: serde::Serialize>(value: &T) -> String {
    serde_json::to_string(value)
        .expect("enum serialization")
        .trim_matches('"')
        .to_string()
}

fn json_vec(value: Option<String>) -> Vec<String> {
    value
        .and_then(|v| serde_json::from_str(&v).ok())
        .unwrap_or_default()
}

fn note_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Note> {
    Ok(Note {
        id: row.get("id")?,
        slug: row.get("slug")?,
        kind: enum_from(row.get::<_, String>("kind")?),
        status: enum_from(row.get::<_, String>("status")?),
        block_id: row.get("block_id")?,
        quote_exact: row.get("quote_exact")?,
        quote_prefix: row.get("quote_prefix")?,
        quote_suffix: row.get("quote_suffix")?,
        quote_raw: row.get("quote_raw")?,
        snippet_kind: row
            .get::<_, Option<String>>("snippet_kind")?
            .map(|value| enum_from::<SnippetKind>(value)),
        snippet_language: row.get("snippet_language")?,
        block_index: row.get("block_index")?,
        anchor_section: row.get("anchor_section")?,
        anchor_article_updated_at: row.get("anchor_article_updated_at")?,
        body: row.get("body")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

fn reply_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<NoteReply> {
    Ok(NoteReply {
        id: row.get("id")?,
        note_id: row.get("note_id")?,
        author: enum_from(row.get::<_, String>("author")?),
        body: row.get("body")?,
        sources_json: row.get("sources_json")?,
        job_id: row.get("job_id")?,
        created_at: row.get("created_at")?,
    })
}


fn publish_target_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<PublishTargetRecord> {
    Ok(PublishTargetRecord {
        slug: row.get("slug")?,
        target: row.get("target")?,
        remote_id: row.get("remote_id")?,
        remote_url: row.get("remote_url")?,
        repo_id: row.get("repo_id")?,
        parent_doc_id: row.get("parent_doc_id")?,
        last_job_id: row.get("last_job_id")?,
        last_payload_hash: row.get("last_payload_hash")?,
        last_verified_at: row.get("last_verified_at")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

fn scan_secret_keys(value: &serde_json::Value, path: &str) -> DomainResult<()> {
    let Some(obj) = value.as_object() else { return Ok(()) };
    let secret = regex::Regex::new(r"(?i)(token|secret|password|passwd|cookie|ak|sk|access.?key)").expect("secret regex");
    for (key, child) in obj {
        let key_path = if path.is_empty() { key.clone() } else { format!("{path}.{key}") };
        if secret.is_match(key) {
            return Err(DomainError::BadRequest(format!("发布设置不允许保存敏感字段：{key_path}")));
        }
        scan_secret_keys(child, &key_path)?;
    }
    Ok(())
}

fn canonical_publish_setting_key(key: &str) -> Option<&'static str> {
    match key {
        "uuapUsername" | "baidu_ku.username" => Some("uuapUsername"),
        "kuRepoId" | "baidu_ku.default_repo_id" => Some("kuRepoId"),
        "kuParentDocId" | "baidu_ku.default_parent_doc_id" => Some("kuParentDocId"),
        "kuBinPath" | "baidu_ku.ku_bin_path" => Some("kuBinPath"),
        _ => None,
    }
}

fn scalar_setting(value: &serde_json::Value, key: &str) -> DomainResult<Option<String>> {
    match value {
        serde_json::Value::Null => Ok(None),
        serde_json::Value::String(value) => Ok(Some(value.trim().to_string())),
        serde_json::Value::Number(value) => Ok(Some(value.to_string())),
        serde_json::Value::Bool(value) => Ok(Some(value.to_string())),
        _ => Err(DomainError::BadRequest(format!("发布设置字段 {key} 必须是字符串"))),
    }
}

pub fn normalize_publish_settings(input: &serde_json::Value) -> DomainResult<HashMap<String, String>> {
    scan_secret_keys(input, "")?;
    let obj = input
        .as_object()
        .ok_or_else(|| DomainError::BadRequest("settings 必须是对象".to_string()))?;
    let mut out = HashMap::new();
    for (key, value) in obj {
        if key == "baidu_ku" {
            if let Some(nested) = value.as_object() {
                for (nested_key, nested_value) in nested {
                    let dotted = format!("baidu_ku.{nested_key}");
                    if let Some(canonical) = canonical_publish_setting_key(&dotted) {
                        if let Some(value) = scalar_setting(nested_value, &dotted)? {
                            if !value.is_empty() { out.insert(canonical.to_string(), value); }
                        }
                    }
                }
                continue;
            }
        }
        if let Some(canonical) = canonical_publish_setting_key(key) {
            if let Some(value) = scalar_setting(value, key)? {
                if !value.is_empty() { out.insert(canonical.to_string(), value); }
            }
        }
    }
    Ok(out)
}

fn topic_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Topic> {
    Ok(Topic {
        id: row.get("id")?,
        title: row.get("title")?,
        prompt: row.get("prompt")?,
        repos: json_vec(row.get("repos_json")?),
        profile_id: row.get("profile_id")?,
        status: enum_from(row.get::<_, String>("status")?),
        suggested_topics: json_vec(row.get("suggested_topics_json")?),
        suggested_tags: json_vec(row.get("suggested_tags_json")?),
        result_slug: row.get("result_slug")?,
        latest_job_id: row.get("latest_job_id")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

pub fn normalize_for_fts(text: &str) -> String {
    let mut out = String::new();
    for ch in text.chars() {
        let c = ch as u32;
        if (0x2e80..=0x9fff).contains(&c)
            || (0xf900..=0xfaff).contains(&c)
            || (0x3040..=0x30ff).contains(&c)
            || (0xac00..=0xd7af).contains(&c)
        {
            out.push(' ');
            out.push(ch);
            out.push(' ');
        } else {
            out.push(ch);
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn fts_match_query(text: &str) -> Option<String> {
    let tokens: Vec<String> = text
        .split_whitespace()
        .map(normalize_for_fts)
        .filter(|t| !t.is_empty())
        .take(16)
        .map(|t| format!("\"{}\"", t.replace('"', "\"\"")))
        .collect();
    (!tokens.is_empty()).then(|| tokens.join(" AND "))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn create_topic_conn(
    conn: &Connection,
    title: &str,
    prompt: &str,
    repos: &[String],
    profile_id: &str,
    status: Option<TopicStatus>,
    suggested_topics: &[String],
    suggested_tags: &[String],
) -> DomainResult<Topic> {
    let id = Uuid::new_v4().to_string();
    let ts = now_iso();
    conn.execute(
        "INSERT INTO topics (id, title, prompt, repos_json, profile_id, status, suggested_topics_json, suggested_tags_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![id, title, prompt, serde_json::to_string(repos)?, profile_id, enum_code(&status.unwrap_or(TopicStatus::Backlog)), serde_json::to_string(suggested_topics)?, serde_json::to_string(suggested_tags)?, ts, ts],
    )?;
    Ok(get_topic_conn(conn, &id)?.expect("created topic"))
}

pub(crate) fn get_topic_conn(conn: &Connection, id: &str) -> DomainResult<Option<Topic>> {
    Ok(conn
        .query_row("SELECT * FROM topics WHERE id = ?", [id], topic_row)
        .optional()?)
}

pub(crate) fn list_topics_conn(conn: &Connection) -> DomainResult<Vec<Topic>> {
    let mut stmt = conn.prepare("SELECT * FROM topics ORDER BY created_at DESC")?;
    let rows = stmt
        .query_map([], topic_row)?
        .collect::<Result<Vec<_>, _>>()?;
    drop(stmt);
    Ok(rows)
}

pub(crate) fn update_topic_conn(
    conn: &Connection,
    id: &str,
    status: Option<TopicStatus>,
    result_slug: Option<Option<&str>>,
    latest_job_id: Option<Option<&str>>,
) -> DomainResult<Option<Topic>> {
    let Some(current) = get_topic_conn(conn, id)? else {
        return Ok(None);
    };
    let result = result_slug
        .map(|v| v.map(str::to_string))
        .unwrap_or(current.result_slug);
    let latest = latest_job_id
        .map(|v| v.map(str::to_string))
        .unwrap_or(current.latest_job_id);
    conn.execute(
        "UPDATE topics SET status = ?, result_slug = ?, latest_job_id = ?, updated_at = ? WHERE id = ?",
        params![enum_code(&status.unwrap_or(current.status)), result, latest, now_iso(), id],
    )?;
    get_topic_conn(conn, id)
}

#[derive(Clone, Debug, Default)]
pub struct NoteAnchorMetadata {
    pub quote_raw: Option<String>,
    pub snippet_kind: Option<SnippetKind>,
    pub snippet_language: Option<String>,
    pub block_index: Option<i64>,
    pub anchor_section: Option<String>,
    pub anchor_article_updated_at: Option<String>,
}

#[derive(Clone)]
pub struct StateStore {
    pub db: SharedDb,
}

impl StateStore {
    pub fn new(db: SharedDb) -> Self {
        Self { db }
    }

    pub fn collections(&self) -> DomainResult<Vec<serde_json::Value>> {
        let conn = lock_db(&self.db)?;
        let mut stmt = conn.prepare("SELECT name, slugs FROM collection_list ORDER BY name")?;
        let rows = stmt.query_map([], |row| {
            Ok(serde_json::json!({
                "name": row.get::<_, String>(0)?,
                "slugs": json_vec(row.get(1)?),
            }))
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn create_collection(&self, name: &str, slug: Option<&str>) -> DomainResult<()> {
        let mut conn = lock_db(&self.db)?;
        let tx = conn.transaction()?;
        if tx.execute(
            "INSERT OR IGNORE INTO collections (name) VALUES (?)",
            [name],
        )? == 0
        {
            return Err(DomainError::Conflict("合集名称已存在".into()));
        }
        if let Some(slug) = slug {
            tx.execute(
                "INSERT INTO collection_articles (name, slug) VALUES (?, ?)",
                [name, slug],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn set_collection_article(
        &self,
        name: &str,
        slug: &str,
        included: bool,
    ) -> DomainResult<()> {
        let conn = lock_db(&self.db)?;
        if !conn
            .prepare("SELECT 1 FROM collections WHERE name = ?")?
            .exists([name])?
        {
            return Err(DomainError::NotFound("合集不存在".into()));
        }
        let sql = if included {
            "INSERT OR IGNORE INTO collection_articles (name, slug) VALUES (?, ?)"
        } else {
            "DELETE FROM collection_articles WHERE name = ? AND slug = ?"
        };
        conn.execute(sql, [name, slug])?;
        Ok(())
    }

    pub fn list_starred_slugs(&self) -> DomainResult<HashSet<String>> {
        let conn = lock_db(&self.db)?;
        let mut stmt = conn.prepare("SELECT slug FROM stars")?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<Result<HashSet<_>, _>>()?;
        Ok(rows)
    }

    pub fn is_starred(&self, slug: &str) -> DomainResult<bool> {
        let conn = lock_db(&self.db)?;
        Ok(conn
            .query_row("SELECT slug FROM stars WHERE slug = ?", [slug], |_| Ok(()))
            .optional()?
            .is_some())
    }

    pub fn set_starred(&self, slug: &str, starred: bool) -> DomainResult<()> {
        let conn = lock_db(&self.db)?;
        if starred {
            conn.execute(
                "INSERT OR IGNORE INTO stars (slug, starred_at) VALUES (?, ?)",
                params![slug, now_iso()],
            )?;
        } else {
            conn.execute("DELETE FROM stars WHERE slug = ?", [slug])?;
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_note(
        &self,
        slug: &str,
        kind: NoteKind,
        body: &str,
        block_id: Option<&str>,
        quote_exact: Option<&str>,
        quote_prefix: Option<&str>,
        quote_suffix: Option<&str>,
        status: Option<NoteStatus>,
    ) -> DomainResult<Note> {
        self.create_note_with_metadata(
            slug,
            kind,
            body,
            block_id,
            quote_exact,
            quote_prefix,
            quote_suffix,
            status,
            &NoteAnchorMetadata::default(),
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_note_with_metadata(
        &self,
        slug: &str,
        kind: NoteKind,
        body: &str,
        block_id: Option<&str>,
        quote_exact: Option<&str>,
        quote_prefix: Option<&str>,
        quote_suffix: Option<&str>,
        status: Option<NoteStatus>,
        metadata: &NoteAnchorMetadata,
    ) -> DomainResult<Note> {
        let id = Uuid::new_v4().to_string();
        let ts = now_iso();
        lock_db(&self.db)?.execute(
            "INSERT INTO notes (id, slug, kind, status, block_id, quote_exact, quote_prefix, quote_suffix, quote_raw, snippet_kind, snippet_language, block_index, anchor_section, anchor_article_updated_at, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                id,
                slug,
                enum_code(&kind),
                enum_code(&status.unwrap_or(NoteStatus::Open)),
                block_id,
                quote_exact,
                quote_prefix,
                quote_suffix,
                metadata.quote_raw,
                metadata.snippet_kind.map(|kind| enum_code(&kind)),
                metadata.snippet_language,
                metadata.block_index,
                metadata.anchor_section,
                metadata.anchor_article_updated_at,
                body,
                ts,
                ts
            ],
        )?;
        self.upsert_note_fts(&id)?;
        Ok(self.get_note(&id)?.expect("created note"))
    }

    pub fn get_note(&self, id: &str) -> DomainResult<Option<Note>> {
        let conn = lock_db(&self.db)?;
        Ok(conn
            .query_row("SELECT * FROM notes WHERE id = ?", [id], note_row)
            .optional()?)
    }

    pub fn list_notes(&self, slug: Option<&str>) -> DomainResult<Vec<Note>> {
        let conn = lock_db(&self.db)?;
        if let Some(slug) = slug {
            let mut stmt =
                conn.prepare("SELECT * FROM notes WHERE slug = ? ORDER BY created_at ASC")?;
            let rows = stmt
                .query_map([slug], note_row)?
                .collect::<Result<Vec<_>, _>>()?;
            drop(stmt);
            Ok(rows)
        } else {
            let mut stmt = conn.prepare("SELECT * FROM notes ORDER BY created_at ASC")?;
            let rows = stmt
                .query_map([], note_row)?
                .collect::<Result<Vec<_>, _>>()?;
            drop(stmt);
            Ok(rows)
        }
    }

    pub fn update_note_anchor(
        &self,
        id: &str,
        block_id: Option<&str>,
        block_index: Option<i64>,
        anchor_section: Option<&str>,
        anchor_article_updated_at: Option<&str>,
    ) -> DomainResult<Option<Note>> {
        lock_db(&self.db)?.execute(
            "UPDATE notes SET block_id = ?, block_index = ?, anchor_section = ?, anchor_article_updated_at = ?, updated_at = ? WHERE id = ?",
            params![block_id, block_index, anchor_section, anchor_article_updated_at, now_iso(), id],
        )?;
        self.get_note(id)
    }

    pub fn update_note(
        &self,
        id: &str,
        body: Option<&str>,
        status: Option<NoteStatus>,
    ) -> DomainResult<Option<Note>> {
        let Some(current) = self.get_note(id)? else {
            return Ok(None);
        };
        lock_db(&self.db)?.execute(
            "UPDATE notes SET body = ?, status = ?, updated_at = ? WHERE id = ?",
            params![
                body.unwrap_or(&current.body),
                enum_code(&status.unwrap_or(current.status)),
                now_iso(),
                id
            ],
        )?;
        if body.is_some() {
            self.upsert_note_fts(id)?;
        }
        self.get_note(id)
    }

    pub fn delete_note(&self, id: &str) -> DomainResult<bool> {
        let conn = lock_db(&self.db)?;
        let deleted = conn.execute("DELETE FROM notes WHERE id = ?", [id])? > 0;
        if deleted {
            conn.execute(
                "DELETE FROM search_fts WHERE entity_type = 'note' AND entity_id = ?",
                [id],
            )?;
        }
        Ok(deleted)
    }

    pub fn create_reply(
        &self,
        note_id: &str,
        author: ReplyAuthor,
        body: &str,
        sources: Option<&serde_json::Value>,
        job_id: Option<&str>,
    ) -> DomainResult<NoteReply> {
        let id = Uuid::new_v4().to_string();
        let reply = {
            let conn = lock_db(&self.db)?;
            conn.execute(
                "INSERT INTO note_replies (id, note_id, author, body, sources_json, job_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                params![id, note_id, enum_code(&author), body, sources.map(serde_json::to_string).transpose()?, job_id, now_iso()],
            )?;
            conn.query_row("SELECT * FROM note_replies WHERE id = ?", [&id], reply_row)?
        };
        self.upsert_note_fts(note_id)?;
        Ok(reply)
    }

    pub fn list_replies(&self, note_ids: &[String]) -> DomainResult<Vec<NoteReply>> {
        if note_ids.is_empty() {
            return Ok(vec![]);
        }
        let marks = note_ids.iter().map(|_| "?").collect::<Vec<_>>().join(", ");
        let sql = format!(
            "SELECT * FROM note_replies WHERE note_id IN ({marks}) ORDER BY created_at ASC"
        );
        let conn = lock_db(&self.db)?;
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt
            .query_map(params_from_iter(note_ids.iter()), reply_row)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_topic(
        &self,
        title: &str,
        prompt: &str,
        repos: &[String],
        profile_id: &str,
        status: Option<TopicStatus>,
        suggested_topics: &[String],
        suggested_tags: &[String],
    ) -> DomainResult<Topic> {
        let conn = lock_db(&self.db)?;
        create_topic_conn(
            &conn,
            title,
            prompt,
            repos,
            profile_id,
            status,
            suggested_topics,
            suggested_tags,
        )
    }

    pub fn get_topic(&self, id: &str) -> DomainResult<Option<Topic>> {
        let conn = lock_db(&self.db)?;
        get_topic_conn(&conn, id)
    }

    pub fn list_topics(&self) -> DomainResult<Vec<Topic>> {
        let conn = lock_db(&self.db)?;
        list_topics_conn(&conn)
    }

    pub fn update_topic(
        &self,
        id: &str,
        status: Option<TopicStatus>,
        result_slug: Option<Option<&str>>,
        latest_job_id: Option<Option<&str>>,
    ) -> DomainResult<Option<Topic>> {
        let conn = lock_db(&self.db)?;
        update_topic_conn(&conn, id, status, result_slug, latest_job_id)
    }

    pub fn delete_topic(&self, id: &str) -> DomainResult<bool> {
        let conn = lock_db(&self.db)?;
        Ok(conn.execute("DELETE FROM topics WHERE id = ?", [id])? > 0)
    }

    fn upsert_note_fts(&self, note_id: &str) -> DomainResult<()> {
        let note = self.get_note(note_id)?;
        let conn = lock_db(&self.db)?;
        conn.execute(
            "DELETE FROM search_fts WHERE entity_type = 'note' AND entity_id = ?",
            [note_id],
        )?;
        if let Some(note) = note {
            let mut stmt = conn.prepare(
                "SELECT body FROM note_replies WHERE note_id = ? ORDER BY created_at ASC",
            )?;
            let replies = stmt
                .query_map([note_id], |r| r.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            let thread = std::iter::once(note.body.clone())
                .chain(replies)
                .collect::<Vec<_>>()
                .join("\n");
            conn.execute(
                "INSERT INTO search_fts (entity_type, entity_id, title, body, tags) VALUES ('note', ?, ?, ?, '')",
                params![note.id, normalize_for_fts(&format!("{} {}", note.slug, enum_code(&note.kind))), normalize_for_fts(&thread)],
            )?;
        }
        Ok(())
    }

    /// Rebuild the small local FTS5 index. This mirrors the TypeScript shortcut:
    /// full replacement is cheap at local-library scale.
    pub fn sync_search_index(&self, articles: &[Article]) -> DomainResult<()> {
        let conn = lock_db(&self.db)?;
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| -> DomainResult<()> {
            conn.execute("DELETE FROM search_fts", [])?;
            for article in articles {
                conn.execute(
                    "INSERT INTO search_fts (entity_type, entity_id, title, body, tags) VALUES ('article', ?, ?, ?, ?)",
                    params![
                        article.slug,
                        normalize_for_fts(&article.title),
                        normalize_for_fts(&format!("{}\n{}", article.summary, article.plain_text)),
                        normalize_for_fts(&article.topics.iter().chain(article.tags.iter()).cloned().collect::<Vec<_>>().join(" "))
                    ],
                )?;
            }
            let mut notes_stmt = conn.prepare("SELECT * FROM notes ORDER BY created_at ASC")?;
            let notes = notes_stmt
                .query_map([], note_row)?
                .collect::<Result<Vec<_>, _>>()?;
            let mut replies_stmt =
                conn.prepare("SELECT * FROM note_replies ORDER BY created_at ASC")?;
            let replies = replies_stmt
                .query_map([], reply_row)?
                .collect::<Result<Vec<_>, _>>()?;
            drop(replies_stmt);
            drop(notes_stmt);
            for note in notes {
                let thread = std::iter::once(note.body.clone())
                    .chain(
                        replies
                            .iter()
                            .filter(|r| r.note_id == note.id)
                            .map(|r| r.body.clone()),
                    )
                    .collect::<Vec<_>>()
                    .join("\n");
                conn.execute(
                    "INSERT INTO search_fts (entity_type, entity_id, title, body, tags) VALUES ('note', ?, ?, ?, '')",
                    params![note.id, normalize_for_fts(&format!("{} {}", note.slug, enum_code(&note.kind))), normalize_for_fts(&thread)],
                )?;
            }
            Ok(())
        })();
        match result {
            Ok(()) => {
                conn.execute_batch("COMMIT")?;
                Ok(())
            }
            Err(error) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(error)
            }
        }
    }

    /// Sync only when the indexed article set differs, matching the local TS fast path.
    pub fn ensure_search_index(&self, articles: &[Article]) -> DomainResult<bool> {
        let mut existing = {
            let conn = lock_db(&self.db)?;
            let mut stmt =
                conn.prepare("SELECT entity_id FROM search_fts WHERE entity_type = 'article'")?;
            let rows = stmt
                .query_map([], |r| r.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            drop(stmt);
            rows
        };
        existing.sort();
        let mut expected = articles.iter().map(|a| a.slug.clone()).collect::<Vec<_>>();
        expected.sort();
        if existing == expected && (!articles.is_empty() || existing.is_empty()) {
            return Ok(false);
        }
        self.sync_search_index(articles)?;
        Ok(true)
    }

    /// Delete article-local state in one transaction; filesystem rollback is handled by delete.rs.
    pub fn delete_article_data(&self, slug: &str) -> DomainResult<()> {
        let conn = lock_db(&self.db)?;
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| -> DomainResult<()> {
            let mut stmt = conn.prepare("SELECT id FROM notes WHERE slug = ?")?;
            let ids = stmt
                .query_map([slug], |r| r.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            drop(stmt);
            conn.execute("DELETE FROM collection_articles WHERE slug = ?", [slug])?;
            conn.execute("DELETE FROM stars WHERE slug = ?", [slug])?;
            if !ids.is_empty() {
                let marks = ids.iter().map(|_| "?").collect::<Vec<_>>().join(", ");
                conn.execute(
                    &format!("DELETE FROM note_replies WHERE note_id IN ({marks})"),
                    params_from_iter(ids.iter()),
                )?;
                conn.execute(&format!("DELETE FROM search_fts WHERE entity_type = 'note' AND entity_id IN ({marks})"), params_from_iter(ids.iter()))?;
            }
            conn.execute("DELETE FROM notes WHERE slug = ?", [slug])?;
            conn.execute(
                "DELETE FROM search_fts WHERE entity_type = 'article' AND entity_id = ?",
                [slug],
            )?;
            conn.execute(
                "UPDATE topics SET result_slug = NULL, updated_at = ? WHERE result_slug = ?",
                params![now_iso(), slug],
            )?;
            Ok(())
        })();
        match result {
            Ok(()) => {
                conn.execute_batch("COMMIT")?;
                Ok(())
            }
            Err(error) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(error)
            }
        }
    }


    pub fn list_publish_targets(&self, slug: &str) -> DomainResult<Vec<PublishTargetRecord>> {
        let conn = lock_db(&self.db)?;
        let mut stmt = conn.prepare("SELECT * FROM article_publish_targets WHERE slug = ? ORDER BY target ASC")?;
        let rows = stmt.query_map([slug], publish_target_row)?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn get_publish_target(&self, slug: &str, target: &str) -> DomainResult<Option<PublishTargetRecord>> {
        let conn = lock_db(&self.db)?;
        Ok(conn
            .query_row(
                "SELECT * FROM article_publish_targets WHERE slug = ? AND target = ?",
                params![slug, target],
                publish_target_row,
            )
            .optional()?)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn upsert_publish_target(
        &self,
        slug: &str,
        target: &str,
        remote_id: &str,
        remote_url: Option<&str>,
        repo_id: Option<&str>,
        parent_doc_id: Option<&str>,
        last_job_id: Option<&str>,
        last_payload_hash: Option<&str>,
        last_verified_at: Option<&str>,
    ) -> DomainResult<PublishTargetRecord> {
        let conn = lock_db(&self.db)?;
        let now = now_iso();
        conn.execute(
            "INSERT INTO article_publish_targets (slug, target, remote_id, remote_url, repo_id, parent_doc_id, last_job_id, last_payload_hash, last_verified_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(slug, target) DO UPDATE SET remote_id = excluded.remote_id, remote_url = excluded.remote_url,
               repo_id = excluded.repo_id, parent_doc_id = excluded.parent_doc_id, last_job_id = excluded.last_job_id,
               last_payload_hash = excluded.last_payload_hash, last_verified_at = excluded.last_verified_at, updated_at = excluded.updated_at",
            params![slug, target, remote_id, remote_url, repo_id, parent_doc_id, last_job_id, last_payload_hash, last_verified_at, now, now],
        )?;
        drop(conn);
        self.get_publish_target(slug, target)?.ok_or_else(|| DomainError::Internal("发布目标写入后读取失败".to_string()))
    }

    pub fn get_publish_settings(&self) -> DomainResult<HashMap<String, String>> {
        let conn = lock_db(&self.db)?;
        let mut stmt = conn.prepare("SELECT key, value_json FROM publish_settings ORDER BY key ASC")?;
        let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
        let mut out = HashMap::new();
        for row in rows {
            let (key, value_json) = row?;
            if let Ok(serde_json::Value::String(value)) = serde_json::from_str::<serde_json::Value>(&value_json) {
                out.insert(key, value);
            }
        }
        Ok(out)
    }

    pub fn set_publish_settings(&self, settings: &serde_json::Value) -> DomainResult<HashMap<String, String>> {
        let normalized = normalize_publish_settings(settings)?;
        let conn = lock_db(&self.db)?;
        let now = now_iso();
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| -> DomainResult<()> {
            conn.execute("DELETE FROM publish_settings", [])?;
            for (key, value) in &normalized {
                conn.execute(
                    "INSERT INTO publish_settings (key, value_json, updated_at) VALUES (?, ?, ?)",
                    params![key, serde_json::to_string(value)?, now],
                )?;
            }
            Ok(())
        })();
        match result {
            Ok(()) => {
                conn.execute_batch("COMMIT")?;
            }
            Err(error) => {
                let _ = conn.execute_batch("ROLLBACK");
                return Err(error);
            }
        }
        drop(conn);
        self.get_publish_settings()
    }

    pub fn fts_lookup(&self, query: &str) -> DomainResult<Vec<(String, String)>> {
        let Some(match_query) = fts_match_query(query) else {
            return Ok(vec![]);
        };
        let conn = lock_db(&self.db)?;
        let Ok(mut stmt) = conn.prepare(
            "SELECT entity_type, entity_id FROM search_fts WHERE search_fts MATCH ? LIMIT 500",
        ) else {
            return Ok(vec![]);
        };
        let rows = stmt.query_map([match_query], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        });
        match rows {
            Ok(rows) => Ok(rows.collect::<Result<Vec<_>, _>>()?),
            Err(_) => Ok(vec![]),
        }
    }
}
