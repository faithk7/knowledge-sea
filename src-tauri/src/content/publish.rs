use crate::content::frontmatter::has_frontmatter_like_block_at_start;
use crate::content::fsutil::{copy_dir_recursive, remove_dir_if_exists, uuid8};
use crate::content::load::{load_content, ArticleRepair};
use crate::content::markdown::{render_markdown, Asset, MechanismDiagrams, RenderContext};
use crate::content::schema::{
    parse_front_matter, validate_taxonomy_value, ArticleAccess, ArticleStatus,
};
use crate::domain::{ArticleOrigin, DomainError, DomainResult, Taxonomy};
use regex::Regex;
use serde::Serialize;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

static CONTENT_PUBLISH_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Default)]
pub struct PublishOptions {
    pub overwrite_slug: Option<String>,
    pub revision_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishResult {
    pub slug: String,
    pub title: String,
    pub assets: Vec<Asset>,
    pub backup_path: Option<String>,
}

pub fn with_content_publish_lock<T>(
    root: &Path,
    fn_once: impl FnOnce() -> DomainResult<T>,
) -> DomainResult<T> {
    let _guard = CONTENT_PUBLISH_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let _file_lock = crate::services::lock::acquire_content_lock(root)?;
    fn_once()
}

impl ArticleRepair {
    pub(crate) fn save(&self, root: &Path) -> std::io::Result<PathBuf> {
        let dir = root.join(".data/revisions").join(&self.slug);
        fs::create_dir_all(&dir)?;
        let id = uuid::Uuid::new_v4();
        let backup = dir.join(format!("repair-{id}.md"));
        let temp = self.file.with_extension(format!("md.{id}.tmp"));
        let permissions = fs::symlink_metadata(&self.file)?.permissions();
        let mut revision = fs::File::create_new(&backup)?;
        revision.set_permissions(permissions.clone())?;
        revision.write_all(self.original.as_bytes())?;
        revision.sync_all()?;
        let mut output = fs::File::create_new(&temp)?;
        let result = (|| {
            output.set_permissions(permissions)?;
            output.write_all(self.replacement.as_bytes())?;
            output.sync_all()?;
            if !fs::symlink_metadata(&self.file)?.is_file()
                || fs::read_to_string(&self.file)? != self.original
            {
                return Err(std::io::Error::other("修复期间文件已变更"));
            }
            fs::rename(&temp, &self.file)
        })();
        if result.is_err() {
            let _ = fs::remove_file(&temp);
        }
        result.map(|_| backup)
    }
}

fn front_matter_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$")
            .expect("frontmatter regex")
    })
}

fn bad(message: impl Into<String>) -> DomainError {
    DomainError::BadRequest(message.into())
}

pub fn is_nonfatal_stale_cross_article_link_error(error: &str) -> bool {
    (error.contains("链接的文章 ") && error.contains(" 不存在或未发布"))
        || (error.contains("related 中的文章「") && error.contains("」不存在"))
}

pub fn fatal_content_errors(errors: &[String]) -> Vec<&str> {
    errors
        .iter()
        .filter(|error| !is_nonfatal_stale_cross_article_link_error(error))
        .map(String::as_str)
        .collect()
}

fn assert_no_symlinks(dir: &Path) -> DomainResult<()> {
    for entry in
        fs::read_dir(dir).map_err(|e| DomainError::Internal(format!("读取暂存目录失败: {e}")))?
    {
        let entry = entry.map_err(|e| DomainError::Internal(e.to_string()))?;
        let path = entry.path();
        let metadata =
            fs::symlink_metadata(&path).map_err(|e| DomainError::Internal(e.to_string()))?;
        let file_type = metadata.file_type();
        if file_type.is_symlink() {
            return Err(bad(format!("暂存产物含符号链接：{}", path.display())));
        }
        if file_type.is_dir() {
            assert_no_symlinks(&path)?;
        } else if !file_type.is_file() {
            return Err(bad(format!("暂存产物含非常规文件：{}", path.display())));
        }
    }
    Ok(())
}

fn is_image_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    ["png", "jpg", "jpeg", "gif", "webp", "svg"]
        .iter()
        .any(|ext| lower.ends_with(&format!(".{ext}")))
}

fn assert_staging_layout(dir: &Path) -> DomainResult<()> {
    for entry in
        fs::read_dir(dir).map_err(|e| DomainError::Internal(format!("读取暂存目录失败: {e}")))?
    {
        let entry = entry.map_err(|e| DomainError::Internal(e.to_string()))?;
        let name = entry.file_name().to_string_lossy().to_string();
        let file_type = entry
            .file_type()
            .map_err(|e| DomainError::Internal(e.to_string()))?;
        if name == "index.md" && file_type.is_file() {
            continue;
        }
        if name == "assets" && file_type.is_dir() {
            continue;
        }
        return Err(bad(format!("暂存产物只允许 index.md 与 assets/：{name}")));
    }
    let assets_dir = dir.join("assets");
    if !assets_dir.exists() {
        return Ok(());
    }
    let mut stack = vec![assets_dir];
    while let Some(current) = stack.pop() {
        for entry in fs::read_dir(&current).map_err(|e| DomainError::Internal(e.to_string()))? {
            let entry = entry.map_err(|e| DomainError::Internal(e.to_string()))?;
            let path = entry.path();
            let file_type = entry
                .file_type()
                .map_err(|e| DomainError::Internal(e.to_string()))?;
            if file_type.is_dir() {
                stack.push(path);
            } else if !file_type.is_file() || !is_image_file(&entry.file_name().to_string_lossy()) {
                return Err(bad(format!("assets/ 只允许图片文件：{}", path.display())));
            }
        }
    }
    Ok(())
}

fn rename_dir(src: &Path, dst: &Path, cleanup: &Path) -> DomainResult<()> {
    fs::rename(src, dst).map_err(|e| {
        let _ = remove_dir_if_exists(cleanup);
        DomainError::Internal(format!(
            "移动目录失败 {} -> {}: {e}",
            src.display(),
            dst.display()
        ))
    })
}

/// 校验暂存 Markdown 后原子移入 content/articles；失败时正式文章库不变。
pub fn publish_staged_article(
    staging_dir: &Path,
    root: &Path,
    options: &PublishOptions,
) -> DomainResult<PublishResult> {
    let index_file = staging_dir.join("index.md");
    if !index_file.exists() {
        return Err(bad("暂存目录缺少 index.md"));
    }
    assert_no_symlinks(staging_dir)?;
    assert_staging_layout(staging_dir)?;

    let raw_file = fs::read_to_string(&index_file)
        .map_err(|e| DomainError::Internal(format!("读取 index.md 失败: {e}")))?
        .trim_start_matches('\u{feff}')
        .to_string();
    let captures = front_matter_re()
        .captures(&raw_file)
        .ok_or_else(|| bad("生成结果缺少 --- 包围的 frontmatter"))?;
    let yaml_text = captures.get(1).expect("frontmatter capture").as_str();
    let yaml_value = serde_yaml::from_str::<serde_yaml::Value>(yaml_text)
        .map_err(|e| bad(format!("frontmatter YAML 无效：{e}")))?;
    let fm = parse_front_matter(yaml_value)
        .map_err(|errs| bad(format!("frontmatter 校验失败：{}", errs.join("；"))))?;
    if fm.status != ArticleStatus::Published
        || fm.access != ArticleAccess::Free
        || fm.published_at.is_none()
    {
        return Err(bad(
            "生成文章必须是 status: published、access: free 且含 published_at",
        ));
    }

    let overwrite = options.overwrite_slug.is_some();
    if let Some(overwrite_slug) = &options.overwrite_slug {
        if fm.slug != *overwrite_slug {
            return Err(bad(format!(
                "暂存文章 slug「{}」与改写目标「{overwrite_slug}」不一致",
                fm.slug
            )));
        }
    }

    let content = load_content(root);
    let fatal_errors = fatal_content_errors(&content.errors);
    if !fatal_errors.is_empty() {
        return Err(bad(format!(
            "现有内容库校验失败，拒绝发布：{}",
            fatal_errors.join("；")
        )));
    }
    let target_exists = content.articles.iter().any(|a| a.slug == fm.slug)
        || root.join("content/articles").join(&fm.slug).exists();
    if overwrite {
        if !target_exists {
            return Err(bad(format!("改写目标「{}」不存在", fm.slug)));
        }
    } else if target_exists {
        return Err(bad(format!("slug「{}」已存在", fm.slug)));
    }
    let topics: std::collections::HashSet<_> = content
        .taxonomy
        .topics
        .iter()
        .map(|t| t.id.as_str())
        .collect();
    let tags: std::collections::HashSet<_> = content
        .taxonomy
        .tags
        .iter()
        .map(|t| t.id.as_str())
        .collect();
    for topic in &fm.topics {
        if !topics.contains(topic.as_str()) {
            return Err(bad(format!("主题「{topic}」不在 taxonomy.yml 中")));
        }
    }
    for tag in &fm.tags {
        if !tags.contains(tag.as_str()) {
            return Err(bad(format!("标签「{tag}」不在 taxonomy.yml 中")));
        }
    }

    let body = captures.get(2).map(|m| m.as_str()).unwrap_or("");
    if has_frontmatter_like_block_at_start(body) {
        return Err(bad("正文开头疑似残留 YAML frontmatter，拒绝发布"));
    }
    let mut render_ctx = RenderContext {
        article_dir: staging_dir.to_path_buf(),
        line_offset: yaml_text.split('\n').count() + 2,
        article_slugs: content
            .articles
            .iter()
            .map(|a| a.slug.clone())
            .chain(content.redirects.keys().cloned())
            .collect(),
        errors: Vec::new(),
        assets: Vec::new(),
        headings: None,
        mechanism_diagrams: fm
            .source
            .as_ref()
            .filter(|source| source.origin == Some(ArticleOrigin::Generated))
            .map(|source| MechanismDiagrams {
                require_section: !source.repos.is_empty(),
            }),
    };
    render_markdown(body, &mut render_ctx);
    if !render_ctx.errors.is_empty() {
        return Err(bad(format!(
            "Markdown 校验失败：{}",
            render_ctx.errors.join("；")
        )));
    }
    let assets = render_ctx.assets.clone();

    let articles_dir = root.join("content/articles");
    let temp_target = articles_dir.join(format!(".publish-{}-{}", fm.slug, uuid::Uuid::new_v4()));
    let final_target = articles_dir.join(&fm.slug);
    fs::create_dir_all(&articles_dir)
        .map_err(|e| DomainError::Internal(format!("创建文章目录失败: {e}")))?;

    let mut backup_path: Option<PathBuf> = None;
    if overwrite {
        let stamp = crate::store::db::now_iso().replace([':', '.'], "-");
        let clean_revision = options
            .revision_id
            .as_deref()
            .unwrap_or("")
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .collect::<String>();
        let revision = if clean_revision.is_empty() {
            stamp
        } else {
            format!("{stamp}-{clean_revision}")
        };
        let path = root
            .join(".data/revisions")
            .join(&fm.slug)
            .join(format!("{revision}.md"));
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| DomainError::Internal(format!("创建修订目录失败: {e}")))?;
        }
        fs::copy(final_target.join("index.md"), &path)
            .map_err(|e| DomainError::Internal(format!("保存修订备份失败: {e}")))?;
        backup_path = Some(path);
    }

    let media_dir = root.join("public/media");
    fs::create_dir_all(&media_dir)
        .map_err(|e| DomainError::Internal(format!("创建媒体目录失败: {e}")))?;
    for asset in &assets {
        fs::copy(&asset.src, media_dir.join(&asset.name))
            .map_err(|e| DomainError::Internal(format!("复制媒体失败 {}: {e}", asset.src)))?;
    }

    if let Err(error) = copy_dir_recursive(staging_dir, &temp_target) {
        let _ = remove_dir_if_exists(&temp_target);
        return Err(error);
    }

    if !overwrite {
        rename_dir(&temp_target, &final_target, &temp_target)?;
    } else {
        let swap_backup = articles_dir.join(format!(".rewrite-backup-{}-{}", fm.slug, uuid8()));
        fs::rename(&final_target, &swap_backup).map_err(|e| {
            let _ = remove_dir_if_exists(&temp_target);
            DomainError::Internal(format!("备份旧文章失败: {e}"))
        })?;
        if let Err(error) = fs::rename(&temp_target, &final_target) {
            let rollback = fs::rename(&swap_backup, &final_target);
            let _ = remove_dir_if_exists(&temp_target);
            return match rollback {
                Ok(()) => Err(DomainError::Internal(format!(
                    "替换文章失败，已回滚: {error}"
                ))),
                Err(rollback_error) => Err(DomainError::Internal(format!(
                    "替换文章失败且回滚失败: {error}; 回滚错误: {rollback_error}"
                ))),
            };
        }
        remove_dir_if_exists(&swap_backup)?;
    }
    remove_dir_if_exists(staging_dir)?;
    Ok(PublishResult {
        slug: fm.slug,
        title: fm.title,
        assets,
        backup_path: backup_path.map(|p| p.to_string_lossy().into_owned()),
    })
}

pub fn taxonomy_summary(root: &Path) -> DomainResult<Taxonomy> {
    let text = fs::read_to_string(root.join("content/taxonomy.yml"))
        .map_err(|e| DomainError::Internal(format!("读取 taxonomy.yml 失败: {e}")))?;
    let value = serde_yaml::from_str::<serde_yaml::Value>(&text)
        .map_err(|e| DomainError::BadRequest(format!("taxonomy.yml YAML 无效：{e}")))?;
    validate_taxonomy_value(&value).map_err(|errs| {
        DomainError::BadRequest(format!("taxonomy.yml 校验失败：{}", errs.join("；")))
    })
}
