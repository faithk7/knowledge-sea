use crate::content::load::{load_content, Content};
use crate::domain::{Article, DomainError, DomainResult};
use crate::harness::profiles::{load_profiles, ProfilesConfig};
use crate::store::db::open_root_database;
use crate::store::search::{SearchQuery, SearchResults, PAGE_SIZE};
use crate::store::{queue::QueueStore, state::StateStore};
use std::collections::HashSet;
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::UNIX_EPOCH;
use unicode_normalization::UnicodeNormalization;

struct CachedContent {
    fingerprint: String,
    content: Arc<Content>,
}

struct CachedProfiles {
    fingerprint: String,
    profiles: Arc<ProfilesConfig>,
}

#[derive(Clone)]
pub struct AppState {
    pub workspace_root: PathBuf,
    pub frontend_dir: PathBuf,
    pub state: StateStore,
    pub queue: QueueStore,
    pub port: u16,
    content_cache: Arc<RwLock<Option<CachedContent>>>,
    profiles_cache: Arc<RwLock<Option<CachedProfiles>>>,
    last_synced_fp: Arc<RwLock<Option<String>>>,
}

fn file_stamp(path: &Path, out: &mut String) {
    let Ok(metadata) = fs::metadata(path) else {
        out.push_str("missing;");
        return;
    };
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    write!(
        out,
        "present:{}:{}:{};",
        metadata.len(),
        modified,
        metadata.is_file()
    )
    .expect("writing to String cannot fail");
}

fn append_file_stamps(dir: &Path, out: &mut String) {
    let mut files = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            match entry.file_type() {
                Ok(file_type) if file_type.is_dir() => stack.push(path),
                Ok(file_type) if file_type.is_file() => files.push(path),
                _ => {}
            }
        }
    }
    files.sort();
    for file in files {
        write!(out, "file:{:?}:", file).expect("writing to String cannot fail");
        file_stamp(&file, out);
    }
}

fn content_fingerprint(root: &Path) -> String {
    let content_dir = root.join("content");
    let mut out = String::new();
    out.push_str("taxonomy:");
    file_stamp(&content_dir.join("taxonomy.yml"), &mut out);
    out.push_str("redirects:");
    file_stamp(&content_dir.join("redirects.yml"), &mut out);

    let articles_dir = content_dir.join("articles");
    let mut entries = fs::read_dir(&articles_dir)
        .map(|entries| entries.flatten().collect::<Vec<_>>())
        .unwrap_or_default();
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let dir = entry.path();
        write!(out, "article-dir:{name:?}:").expect("writing to String cannot fail");
        if entry.file_type().is_ok_and(|file_type| file_type.is_dir()) {
            file_stamp(&dir.join("index.md"), &mut out);
            append_file_stamps(&dir.join("assets"), &mut out);
        } else {
            file_stamp(&dir, &mut out);
        }
    }
    out
}

fn env_override(name: &str) -> String {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_default()
}

fn profiles_fingerprint(root: &Path) -> String {
    let mut out = String::new();
    file_stamp(&root.join("config/profiles.yml"), &mut out);
    write!(
        out,
        "env:{:?}:{:?}",
        env_override("KNOWLEDGE_SEA_BACKEND"),
        env_override("KNOWLEDGE_SEA_MODEL")
    )
    .expect("writing to String cannot fail");
    out
}

fn read_lock<T>(lock: &RwLock<T>) -> std::sync::RwLockReadGuard<'_, T> {
    lock.read().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn write_lock<T>(lock: &RwLock<T>) -> std::sync::RwLockWriteGuard<'_, T> {
    lock.write()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn norm(text: &str) -> String {
    text.nfkc().collect::<String>().to_lowercase()
}

fn parse_list(values: &[String], max: usize) -> Vec<String> {
    let mut unique = Vec::new();
    for value in values.iter().map(|v| v.trim()).filter(|v| !v.is_empty()) {
        if !unique.iter().any(|seen| seen == value) {
            unique.push(value.to_string());
        }
        if unique.len() == max {
            break;
        }
    }
    unique
}

impl AppState {
    pub fn open(workspace_root: PathBuf, frontend_dir: PathBuf, port: u16) -> DomainResult<Self> {
        let db = open_root_database(&workspace_root)?;
        Ok(Self {
            workspace_root,
            frontend_dir,
            state: StateStore::new(db.clone()),
            queue: QueueStore::new(db),
            port,
            content_cache: Arc::new(RwLock::new(None)),
            profiles_cache: Arc::new(RwLock::new(None)),
            last_synced_fp: Arc::new(RwLock::new(None)),
        })
    }

    fn load_content_with_fingerprint(&self) -> DomainResult<(Arc<Content>, String)> {
        let fingerprint = content_fingerprint(&self.workspace_root);
        if let Some(entry) = read_lock(&self.content_cache)
            .as_ref()
            .filter(|entry| entry.fingerprint == fingerprint)
        {
            return Ok((Arc::clone(&entry.content), fingerprint));
        }

        let content = load_content(&self.workspace_root);
        if !content.errors.is_empty() {
            if content.articles.is_empty() {
                return Err(DomainError::Internal(format!(
                    "内容校验失败：\n{}",
                    content.errors.join("\n")
                )));
            }
            tracing::warn!(
                "内容校验存在非致命警告（已继续加载文章库）：\n{}",
                content.errors.join("\n")
            );
        }
        let content = Arc::new(content);
        let mut cache = write_lock(&self.content_cache);
        if let Some(entry) = cache
            .as_ref()
            .filter(|entry| entry.fingerprint == fingerprint)
        {
            return Ok((Arc::clone(&entry.content), fingerprint));
        }
        *cache = Some(CachedContent {
            fingerprint: fingerprint.clone(),
            content: Arc::clone(&content),
        });
        Ok((content, fingerprint))
    }

    pub fn load_content(&self) -> DomainResult<Arc<Content>> {
        self.load_content_with_fingerprint()
            .map(|(content, _)| content)
    }

    pub fn invalidate_content_cache(&self) {
        *write_lock(&self.content_cache) = None;
        *write_lock(&self.last_synced_fp) = None;
    }

    pub fn remove_article_from_cache(&self, slug: &str) {
        let mut cache = write_lock(&self.content_cache);
        let Some(entry) = cache.as_ref() else {
            drop(cache);
            *write_lock(&self.last_synced_fp) = None;
            return;
        };
        let old_fingerprint = entry.fingerprint.clone();
        let mut updated = entry.content.as_ref().clone();
        updated.articles.retain(|article| article.slug != slug);
        let new_fingerprint = content_fingerprint(&self.workspace_root);
        *cache = Some(CachedContent {
            fingerprint: new_fingerprint.clone(),
            content: Arc::new(updated),
        });
        drop(cache);

        let mut last_synced = write_lock(&self.last_synced_fp);
        if last_synced.as_deref() == Some(old_fingerprint.as_str()) {
            *last_synced = Some(new_fingerprint);
        }
    }

    fn ensure_search_index_synced(
        &self,
        articles: &[Article],
        fingerprint: &str,
    ) -> DomainResult<bool> {
        let mut last_synced = write_lock(&self.last_synced_fp);
        if last_synced.as_deref() == Some(fingerprint) {
            return Ok(false);
        }
        self.state.sync_search_index(articles)?;
        *last_synced = Some(fingerprint.to_string());
        Ok(true)
    }

    pub fn sync_search_index(&self) -> DomainResult<bool> {
        let (content, fingerprint) = self.load_content_with_fingerprint()?;
        self.ensure_search_index_synced(&content.articles, &fingerprint)
    }

    pub(crate) fn refresh_workspace(&self, previous_results: &str) -> DomainResult<String> {
        let mut results = String::new();
        append_file_stamps(&self.workspace_root.join("content/results"), &mut results);
        if self.sync_search_index()? || results != previous_results {
            crate::store::db::import_results(&self.state.db, &self.workspace_root)?;
        }
        Ok(results)
    }

    // shortcut: search filtering duplicates store::search to reuse cached content, refactor store::search to accept Content and delete this copy.
    pub fn search(&self, query: &SearchQuery) -> DomainResult<SearchResults> {
        let (content, fingerprint) = self.load_content_with_fingerprint()?;
        self.ensure_search_index_synced(&content.articles, &fingerprint)?;

        let topics = parse_list(&query.topics, 5);
        let tags = parse_list(&query.tags, 5);
        let starred_slugs = self.state.list_starred_slugs()?;
        let q = query
            .q
            .as_deref()
            .map(str::trim)
            .map(|q| q.chars().take(80).collect::<String>())
            .unwrap_or_default();
        let normalized_q = norm(&q);

        let mut pool: Vec<&Article> = content.articles.iter().collect();
        if !topics.is_empty() {
            pool.retain(|article| {
                topics
                    .iter()
                    .all(|topic| article.topics.iter().any(|candidate| candidate == topic))
            });
        }
        if !tags.is_empty() {
            pool.retain(|article| {
                tags.iter()
                    .all(|tag| article.tags.iter().any(|candidate| candidate == tag))
            });
        }
        if query.starred {
            pool.retain(|article| starred_slugs.contains(&article.slug));
        }

        if !normalized_q.is_empty() {
            let hits = self.state.fts_lookup(&q)?;
            let article_hit_slugs: HashSet<String> = hits
                .iter()
                .filter(|(kind, _)| kind == "article")
                .map(|(_, id)| id.clone())
                .collect();
            let note_hit_slugs: HashSet<String> = if query.include_notes {
                let note_ids: HashSet<&str> = hits
                    .iter()
                    .filter(|(kind, _)| kind == "note")
                    .map(|(_, id)| id.as_str())
                    .collect();
                self.state
                    .list_notes(None)?
                    .into_iter()
                    .filter(|note| note_ids.contains(note.id.as_str()))
                    .map(|note| note.slug)
                    .collect()
            } else {
                HashSet::new()
            };
            pool.retain(|article| {
                let direct_text = format!(
                    "{} {} {} {} {}",
                    article.title,
                    article.summary,
                    article.plain_text,
                    article.topics.join(" "),
                    article.tags.join(" ")
                );
                let direct = norm(&direct_text).contains(&normalized_q);
                direct
                    || article_hit_slugs.contains(&article.slug)
                    || note_hit_slugs.contains(&article.slug)
            });
        }

        let total = pool.len();
        let page_count = total.div_ceil(PAGE_SIZE).max(1);
        let page = query.page.unwrap_or(1).clamp(1, page_count);
        let items = pool
            .into_iter()
            .skip((page - 1) * PAGE_SIZE)
            .take(PAGE_SIZE)
            .map(|article| {
                let mut meta = article.to_meta();
                meta.starred = Some(starred_slugs.contains(&article.slug));
                meta
            })
            .collect();
        Ok(SearchResults {
            items,
            total,
            page,
            page_count,
        })
    }

    pub fn profiles(&self) -> DomainResult<Arc<ProfilesConfig>> {
        let fingerprint = profiles_fingerprint(&self.workspace_root);
        if let Some(entry) = read_lock(&self.profiles_cache)
            .as_ref()
            .filter(|entry| entry.fingerprint == fingerprint)
        {
            return Ok(Arc::clone(&entry.profiles));
        }

        let profiles = Arc::new(
            load_profiles(&self.workspace_root)
                .map_err(|error| DomainError::Internal(error.to_string()))?,
        );
        let mut cache = write_lock(&self.profiles_cache);
        if let Some(entry) = cache
            .as_ref()
            .filter(|entry| entry.fingerprint == fingerprint)
        {
            return Ok(Arc::clone(&entry.profiles));
        }
        *cache = Some(CachedProfiles {
            fingerprint,
            profiles: Arc::clone(&profiles),
        });
        Ok(profiles)
    }
}
