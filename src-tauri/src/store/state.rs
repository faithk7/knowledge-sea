use crate::domain::{
    Article, DomainResult, Note, NoteKind, NoteReply, NoteStatus, ReplyAuthor, Topic, TopicStatus,
};
use crate::store::db::{lock_db, now_iso, SharedDb};
use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use std::collections::HashSet;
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

#[derive(Clone)]
pub struct StateStore {
    pub db: SharedDb,
}

impl StateStore {
    pub fn new(db: SharedDb) -> Self {
        Self { db }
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
        let id = Uuid::new_v4().to_string();
        let ts = now_iso();
        lock_db(&self.db)?.execute(
            "INSERT INTO notes (id, slug, kind, status, block_id, quote_exact, quote_prefix, quote_suffix, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![id, slug, enum_code(&kind), enum_code(&status.unwrap_or(NoteStatus::Open)), block_id, quote_exact, quote_prefix, quote_suffix, body, ts, ts],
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
