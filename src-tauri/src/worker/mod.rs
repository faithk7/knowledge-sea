pub mod answer_question;
pub mod generate_article;
mod paragraph_diagrams;
pub mod publish_baidu_ku;
pub mod rewrite_article;
pub mod runner;
mod validation_repair;

use crate::content::load::{load_with_repairs, Content};
use crate::content::publish::{fatal_content_errors, is_nonfatal_stale_cross_article_link_error};
use crate::domain::{DomainError, Job};
use crate::harness::{HarnessError, HarnessProfile, HarnessRunner, LogCallback};
use crate::store::{queue::QueueStore, state::StateStore};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

pub use runner::{
    run_job, run_job_with_options, start_worker, start_worker_with_adapter, sync_job_side_effects,
    WorkerHandle,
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
    pub on_activity: crate::harness::ActivityCallback,
}

impl JobContext {
    fn load_for_job(&self) -> Result<Content, HarnessError> {
        crate::content::publish::with_content_publish_lock(&self.root, || {
            let mut repairs = Vec::new();
            let content = load_with_repairs(&self.root, &mut repairs);
            check_content(&content)?;
            for repair in repairs {
                let backup = repair.save(&self.root).map_err(|e| {
                    DomainError::Internal(format!("修复 {} 失败：{e}", repair.file.display()))
                })?;
                self.log(
                    "info",
                    &format!(
                        "已修复 {} 的重复 frontmatter，原文备份：{}",
                        repair.slug,
                        backup.display()
                    ),
                );
            }
            Ok(content)
        })
        .map_err(|error| match error {
            DomainError::BadRequest(message) => HarnessError::permanent(message),
            other => domain_err(other),
        })
    }

    pub fn log(&self, level: &str, message: &str) {
        (self.on_log)(level, message);
    }
}

pub(crate) fn domain_err(error: DomainError) -> HarnessError {
    HarnessError::retryable(error.to_string())
}

pub(crate) fn io_err(context: &str, error: std::io::Error) -> HarnessError {
    HarnessError::retryable(format!("{context}：{error}"))
}

fn check_content(content: &Content) -> Result<(), DomainError> {
    for error in content
        .errors
        .iter()
        .filter(|error| is_nonfatal_stale_cross_article_link_error(error))
    {
        tracing::warn!(error = %error, "忽略现有文章中的失效站内链接");
    }
    let fatal_errors = fatal_content_errors(&content.errors);
    if !fatal_errors.is_empty() {
        return Err(DomainError::BadRequest(format!(
            "现有内容库校验失败：{}",
            fatal_errors.join("；")
        )));
    }
    Ok(())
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
    crate::content::publish::with_content_publish_lock(root, || {
        let content = crate::content::load::load_content(root);
        check_content(&content)?;
        state.sync_search_index(&content.articles)
    })
    .map_err(domain_err)
}
