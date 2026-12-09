pub mod answer_question;
pub mod generate_article;
pub mod rewrite_article;
pub mod runner;

use crate::content::publish::{fatal_content_errors, is_nonfatal_stale_cross_article_link_error};
use crate::domain::{Article, DomainError, Job, Taxonomy};
use crate::harness::{HarnessError, HarnessProfile, HarnessRunner, LogCallback};
use crate::store::{queue::QueueStore, state::StateStore};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

pub use runner::{
    run_job, start_worker, start_worker_with_adapter, sync_job_side_effects, WorkerHandle,
};

#[derive(Clone)]
pub struct JobContext {
    pub root: PathBuf,
    pub job: Job,
    pub profile: HarnessProfile,
    pub cancellation: CancellationToken,
    pub state: StateStore,
    pub queue: QueueStore,
    pub adapter: Arc<dyn HarnessRunner>,
    pub on_log: LogCallback,
}

impl JobContext {
    pub fn log(&self, level: &str, message: &str) {
        let _ = self.queue.append_job_log(&self.job.id, level, message);
        (self.on_log)(level, message);
    }
}

pub(crate) fn domain_err(error: DomainError) -> HarnessError {
    HarnessError::retryable(error.to_string())
}

pub(crate) fn io_err(context: &str, error: std::io::Error) -> HarnessError {
    HarnessError::retryable(format!("{context}：{error}"))
}

pub(crate) fn load_content_checked(
    root: &Path,
) -> Result<crate::content::load::Content, HarnessError> {
    let content = crate::content::load::load_content(root);
    for error in content
        .errors
        .iter()
        .filter(|error| is_nonfatal_stale_cross_article_link_error(error))
    {
        tracing::warn!(error = %error, "忽略现有文章中的失效站内链接");
    }
    let fatal_errors = fatal_content_errors(&content.errors);
    if !fatal_errors.is_empty() {
        return Err(HarnessError::retryable(format!(
            "现有内容库校验失败：{}",
            fatal_errors.join("；")
        )));
    }
    Ok(content)
}

pub(crate) fn taxonomy_summary(root: &Path) -> Taxonomy {
    crate::content::load::load_content(root).taxonomy
}

pub(crate) fn find_article(root: &Path, slug: &str) -> Result<Option<Article>, HarnessError> {
    Ok(load_content_checked(root)?
        .articles
        .into_iter()
        .find(|a| a.slug == slug))
}

pub(crate) fn staging_dir(root: &Path, job_id: &str) -> PathBuf {
    root.join(".data/staging").join(job_id)
}

pub(crate) fn prepare_staging(root: &Path, job_id: &str) -> Result<PathBuf, HarnessError> {
    let dir = staging_dir(root, job_id);
    if dir.exists() {
        std::fs::remove_dir_all(&dir).map_err(|e| io_err("清理暂存目录失败", e))?;
    }
    std::fs::create_dir_all(&dir).map_err(|e| io_err("创建暂存目录失败", e))?;
    Ok(dir)
}

pub(crate) fn sync_index_under_lock(root: &Path, state: &StateStore) -> Result<(), HarnessError> {
    crate::content::publish::with_content_publish_lock(|| {
        let content = load_content_checked(root).map_err(|e| DomainError::Internal(e.message))?;
        state.sync_search_index(&content.articles)
    })
    .map_err(domain_err)
}
