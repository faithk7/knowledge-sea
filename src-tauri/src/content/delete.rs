use crate::content::fsutil::{copy_dir_recursive, remove_dir_if_exists, uuid8};
use crate::content::publish::with_content_publish_lock;
use crate::domain::{DomainError, DomainResult};
use crate::store::db::{lock_db, now_iso, SharedDb};
use crate::store::queue::QueueStore;
use crate::store::state::StateStore;
use regex::Regex;
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::OnceLock;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteResult {
    pub slug: String,
    pub deleted: bool,
    pub trash_path: String,
}

fn slug_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z0-9]+(?:-[a-z0-9]+)*$").expect("slug regex"))
}

fn json_string<'a>(payload: &'a serde_json::Value, key: &str) -> Option<&'a str> {
    payload.get(key).and_then(|v| v.as_str())
}

pub fn active_job_targets_slug(db: &SharedDb, slug: &str) -> DomainResult<bool> {
    let conn = lock_db(db)?;
    let mut stmt =
        conn.prepare("SELECT type, payload_json FROM jobs WHERE status IN ('queued', 'running')")?;
    let rows = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    drop(stmt);
    if rows.is_empty() {
        return Ok(false);
    }

    let mut note_slugs = HashMap::new();
    if rows
        .iter()
        .any(|(job_type, _)| job_type == "answer_question")
    {
        let mut note_stmt = conn.prepare("SELECT id, slug FROM notes")?;
        for row in note_stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?
        {
            note_slugs.insert(row.0, row.1);
        }
        drop(note_stmt);
    }

    let mut topic_slugs = HashMap::new();
    if rows
        .iter()
        .any(|(job_type, _)| job_type == "generate_article")
    {
        let mut topic_stmt = conn.prepare("SELECT id, result_slug FROM topics")?;
        for row in topic_stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?
        {
            if let Some(result_slug) = row.1 {
                topic_slugs.insert(row.0, result_slug);
            }
        }
        drop(topic_stmt);
    }

    for (job_type, payload_json) in rows {
        let Ok(payload) = serde_json::from_str::<serde_json::Value>(&payload_json) else {
            continue;
        };
        if [
            "slug",
            "articleSlug",
            "article_slug",
            "resultSlug",
            "result_slug",
        ]
        .iter()
        .any(|key| json_string(&payload, key) == Some(slug))
        {
            return Ok(true);
        }
        if job_type == "answer_question" {
            let note_id =
                json_string(&payload, "noteId").or_else(|| json_string(&payload, "note_id"));
            if note_id.is_some_and(|id| {
                note_slugs
                    .get(id)
                    .is_some_and(|note_slug| note_slug == slug)
            }) {
                return Ok(true);
            }
        }
        if job_type == "generate_article" {
            let topic_id =
                json_string(&payload, "topicId").or_else(|| json_string(&payload, "topic_id"));
            if topic_id.is_some_and(|id| {
                topic_slugs
                    .get(id)
                    .is_some_and(|result_slug| result_slug == slug)
            }) {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

fn assert_safe_tree(target: &Path) -> DomainResult<()> {
    let mut stack = vec![target.to_path_buf()];
    while let Some(path) = stack.pop() {
        let metadata = fs::symlink_metadata(&path).map_err(|e| {
            DomainError::Internal(format!("读取文件状态失败 {}: {e}", path.display()))
        })?;
        let file_type = metadata.file_type();
        if file_type.is_symlink() {
            return Err(DomainError::BadRequest("拒绝删除包含符号链接的目录".into()));
        }
        if file_type.is_dir() {
            for entry in fs::read_dir(&path).map_err(|e| {
                DomainError::Internal(format!("读取目录失败 {}: {e}", path.display()))
            })? {
                stack.push(
                    entry
                        .map_err(|e| DomainError::Internal(e.to_string()))?
                        .path(),
                );
            }
        } else if !file_type.is_file() {
            return Err(DomainError::BadRequest(
                "拒绝删除包含非常规文件的目录".into(),
            ));
        }
    }
    Ok(())
}

fn move_dir(src: &Path, dst: &Path) -> DomainResult<()> {
    match fs::rename(src, dst) {
        Ok(()) => Ok(()),
        Err(error) if error.raw_os_error() == Some(18) => {
            copy_dir_recursive(src, dst)?;
            remove_dir_if_exists(src)
        }
        Err(error) => Err(DomainError::Internal(format!(
            "移动目录失败 {}: {error}",
            src.display()
        ))),
    }
}

fn timestamp_slug() -> String {
    now_iso().replace([':', '.'], "-")
}

pub fn delete_article_by_slug(
    slug: &str,
    root: &Path,
    state: &StateStore,
    queue: &QueueStore,
) -> DomainResult<DeleteResult> {
    with_content_publish_lock(root, || {
        if !slug_re().is_match(slug) {
            return Err(DomainError::BadRequest("无效的文章 slug".into()));
        }
        let articles_root = root.join("content/articles");
        let target = articles_root.join(slug);
        if !target.is_dir() {
            return Err(DomainError::NotFound("文章不存在".into()));
        }
        assert_safe_tree(&target)?;
        if active_job_targets_slug(&queue.db, slug)? {
            return Err(DomainError::Conflict(
                "文章仍有排队或运行中的任务，无法删除".into(),
            ));
        }

        let trash_root = root.join(".data/trash");
        fs::create_dir_all(&trash_root)
            .map_err(|e| DomainError::Internal(format!("创建回收站失败: {e}")))?;
        let trash_target = trash_root.join(format!("{slug}-{}-{}", timestamp_slug(), uuid8()));
        move_dir(&target, &trash_target)?;

        if let Err(error) = state.delete_article_data(slug) {
            if let Err(restore_error) = move_dir(&trash_target, &target) {
                return Err(DomainError::Internal(format!(
                    "数据库删除失败且恢复失败: {error}; 恢复错误: {restore_error}"
                )));
            }
            let _ = remove_dir_if_exists(&trash_target);
            return Err(error);
        }
        let _ = remove_dir_if_exists(&trash_target.join(".delete-partial"));
        Ok(DeleteResult {
            slug: slug.into(),
            deleted: true,
            trash_path: trash_target.to_string_lossy().into_owned(),
        })
    })
}
