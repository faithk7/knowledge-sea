pub mod deepseek;
pub mod github;
pub mod mcp;
pub mod profiles;
pub mod prompts;
mod rate_limit;
pub use rate_limit::RateLimit;

use serde::{Deserialize, Serialize};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

pub use deepseek::{build_dsh_patch_yaml, DeepSeekHarnessAdapter};
pub use profiles::{
    load_profiles, resolve_profile, BackendConfig, HarnessProfile, ProfileKind, ProfilesConfig,
};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct HarnessCitation {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub source: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessUsage {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    pub duration_ms: u64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessResult {
    pub output_text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifacts_dir: Option<String>,
    #[serde(default)]
    pub citations: Vec<HarnessCitation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<HarnessUsage>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
}

#[derive(Debug, Clone)]
pub struct HarnessError {
    pub message: String,
    pub retryable: bool,
    pub rate_limit: Option<RateLimit>,
}

impl HarnessError {
    pub fn new(message: impl Into<String>, retryable: bool) -> Self {
        Self {
            message: message.into(),
            retryable,
            rate_limit: None,
        }
    }
    pub fn retryable(message: impl Into<String>) -> Self {
        Self::new(message, true)
    }
    pub fn permanent(message: impl Into<String>) -> Self {
        Self::new(message, false)
    }
    pub fn cancelled() -> Self {
        Self::retryable("任务已取消或超时")
    }
}

impl std::fmt::Display for HarnessError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for HarnessError {}

impl From<crate::domain::DomainError> for HarnessError {
    fn from(value: crate::domain::DomainError) -> Self {
        Self::retryable(value.to_string())
    }
}
impl From<std::io::Error> for HarnessError {
    fn from(value: std::io::Error) -> Self {
        Self::retryable(value.to_string())
    }
}
impl From<serde_json::Error> for HarnessError {
    fn from(value: serde_json::Error) -> Self {
        Self::retryable(value.to_string())
    }
}

pub type LogCallback = Arc<dyn Fn(&str, &str) + Send + Sync>;
pub type ActivityCallback = Arc<dyn Fn() + Send + Sync>;

#[derive(Clone)]
pub struct HarnessRequest {
    pub job_id: String,
    pub job_type: String,
    pub profile: HarnessProfile,
    pub system_prompt: String,
    pub user_prompt: String,
    pub article_title: Option<String>,
    pub repos: Vec<String>,
    pub working_dir: Option<PathBuf>,
    pub draft_store: Option<(crate::store::queue::QueueStore, String, Option<String>)>,
    pub workspace_root: Option<PathBuf>,
    pub cancellation: CancellationToken,
    pub on_log: LogCallback,
    pub on_activity: Option<ActivityCallback>,
}

impl HarnessRequest {
    pub fn log(&self, level: &str, message: &str) {
        (self.on_log)(level, message);
    }
}

pub type HarnessFuture<'a> =
    Pin<Box<dyn Future<Output = Result<HarnessResult, HarnessError>> + Send + 'a>>;

pub trait HarnessRunner: Send + Sync {
    fn id(&self) -> &str;
    fn run<'a>(&'a self, req: &'a HarnessRequest) -> HarnessFuture<'a>;
}

pub fn adapter_by_id(id: &str) -> Result<Arc<dyn HarnessRunner>, HarnessError> {
    if id == DeepSeekHarnessAdapter::id_const() {
        Ok(Arc::new(DeepSeekHarnessAdapter))
    } else {
        Err(HarnessError::permanent(format!(
            "未知 Harness adapter：{id}"
        )))
    }
}
