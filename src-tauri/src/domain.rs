use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum DomainError {
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    BadRequest(String),
    #[error("{0}")]
    Conflict(String),
    #[error("{0}")]
    Forbidden(String),
    #[error("{0}")]
    Internal(String),
}

impl DomainError {
    pub fn status(&self) -> u16 {
        match self {
            Self::NotFound(_) => 404,
            Self::BadRequest(_) => 400,
            Self::Conflict(_) => 409,
            Self::Forbidden(_) => 403,
            Self::Internal(_) => 500,
        }
    }

    pub fn internal(error: impl std::fmt::Display) -> Self {
        Self::Internal(error.to_string())
    }
}

impl From<rusqlite::Error> for DomainError {
    fn from(value: rusqlite::Error) -> Self {
        Self::Internal(value.to_string())
    }
}

impl From<std::io::Error> for DomainError {
    fn from(value: std::io::Error) -> Self {
        Self::Internal(value.to_string())
    }
}

impl From<serde_json::Error> for DomainError {
    fn from(value: serde_json::Error) -> Self {
        Self::Internal(value.to_string())
    }
}

pub type DomainResult<T> = Result<T, DomainError>;

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ArticleSource {
    pub origin: Option<ArticleOrigin>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
    #[serde(default)]
    pub repos: Vec<String>,
    #[serde(default)]
    pub references: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generated_at: Option<String>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ArticleOrigin {
    Manual,
    Generated,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Language {
    Zh,
    En,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ArticleMeta {
    pub slug: String,
    pub title: String,
    pub summary: String,
    pub topics: Vec<String>,
    pub tags: Vec<String>,
    pub language: Language,
    pub published_at: String,
    pub recommended: bool,
    pub related: Vec<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<ArticleSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub starred: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plain_text: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct ArticleHeading {
    pub id: String,
    pub text: String,
    pub depth: u8,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Article {
    pub slug: String,
    pub title: String,
    pub summary: String,
    pub topics: Vec<String>,
    pub tags: Vec<String>,
    pub language: Language,
    pub published_at: String,
    pub recommended: bool,
    pub related: Vec<String>,
    pub updated_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<ArticleSource>,
    pub html: String,
    pub markdown: String,
    pub plain_text: String,
    pub headings: Vec<ArticleHeading>,
}

impl Article {
    pub fn to_meta(&self) -> ArticleMeta {
        ArticleMeta {
            slug: self.slug.clone(),
            title: self.title.clone(),
            summary: self.summary.clone(),
            topics: self.topics.clone(),
            tags: self.tags.clone(),
            language: self.language,
            published_at: self.published_at.clone(),
            recommended: self.recommended,
            related: self.related.clone(),
            updated_at: self.updated_at.clone(),
            source: self.source.clone(),
            starred: None,
            plain_text: Some(self.plain_text.clone()),
        }
    }
}

impl From<&Article> for ArticleMeta {
    fn from(value: &Article) -> Self {
        value.to_meta()
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct TaxonomyTerm {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Taxonomy {
    pub topics: Vec<TaxonomyTerm>,
    pub tags: Vec<TaxonomyTerm>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum NoteKind {
    Note,
    Question,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum SnippetKind {
    Paragraph,
    Heading,
    Code,
    Quote,
    ListItem,
    Table,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum NoteStatus {
    Open,
    Queued,
    Answered,
    Resolved,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TopicStatus {
    Backlog,
    Queued,
    Running,
    Done,
    Failed,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum JobStatus {
    Queued,
    Running,
    Done,
    Failed,
    Cancelled,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ReplyAuthor {
    User,
    Assistant,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    pub id: String,
    pub slug: String,
    pub kind: NoteKind,
    pub status: NoteStatus,
    pub block_id: Option<String>,
    pub quote_exact: Option<String>,
    pub quote_prefix: Option<String>,
    pub quote_suffix: Option<String>,
    pub quote_raw: Option<String>,
    pub snippet_kind: Option<SnippetKind>,
    pub snippet_language: Option<String>,
    pub block_index: Option<i64>,
    pub anchor_section: Option<String>,
    pub anchor_article_updated_at: Option<String>,
    pub body: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NoteReply {
    pub id: String,
    pub note_id: String,
    pub author: ReplyAuthor,
    pub body: String,
    pub sources_json: Option<String>,
    pub job_id: Option<String>,
    pub created_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Topic {
    pub id: String,
    pub title: String,
    pub prompt: String,
    pub repos: Vec<String>,
    pub profile_id: String,
    pub status: TopicStatus,
    pub suggested_topics: Vec<String>,
    pub suggested_tags: Vec<String>,
    pub result_slug: Option<String>,
    pub latest_job_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub id: String,
    #[serde(rename = "type")]
    pub job_type: String,
    pub idempotency_key: Option<String>,
    pub profile_id: String,
    pub payload_json: String,
    pub result_json: Option<String>,
    pub status: JobStatus,
    pub priority: i64,
    pub attempts: i64,
    pub max_attempts: i64,
    #[serde(default)]
    pub rate_limit_retries: i64,
    #[serde(default)]
    pub rate_limit_wait_ms: i64,
    pub attempt_started_at: Option<String>,
    pub last_activity_at: Option<String>,
    pub timeout_sec: Option<i64>,
    pub idle_timeout_sec: Option<i64>,
    pub run_after: String,
    pub lease_owner: Option<String>,
    #[serde(alias = "leaseUntil")]
    pub lease_expires_at: Option<String>,
    pub cancel_requested: bool,
    pub error: Option<String>,
    pub created_at: String,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
}

impl Job {
    /// Compatibility alias for the name used by the desktop wave plan.
    pub fn lease_until(&self) -> Option<&str> {
        self.lease_expires_at.as_deref()
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PublishTargetRecord {
    pub slug: String,
    pub target: String,
    pub remote_id: String,
    pub remote_url: Option<String>,
    pub repo_id: Option<String>,
    pub parent_doc_id: Option<String>,
    pub last_job_id: Option<String>,
    pub last_payload_hash: Option<String>,
    pub last_verified_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct JobLog {
    pub id: i64,
    pub job_id: String,
    pub level: String,
    pub message: String,
    pub created_at: String,
}
