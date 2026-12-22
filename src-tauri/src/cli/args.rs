use super::client::RuntimeMode;
use super::output::OutputFormat;
use clap::{Args, Parser, Subcommand, ValueEnum};
use std::path::PathBuf;

#[derive(Debug, Parser)]
#[command(
    name = "ks",
    version,
    about = "AI-agent-first CLI for Knowledge Sea",
    disable_help_subcommand = false
)]
pub struct Cli {
    /// Override Knowledge Sea workspace directory.
    #[arg(long, global = true, value_name = "PATH")]
    pub workspace: Option<PathBuf>,

    /// Output format (defaults to json when stdout is non-TTY, text when TTY).
    #[arg(long, global = true, value_enum)]
    pub format: Option<OutputFormat>,

    /// Shorthand for --format json.
    #[arg(long, global = true)]
    pub json: bool,

    /// Runtime routing mode: auto (daemon if healthy, else direct), client, or direct.
    #[arg(long, global = true, value_enum, default_value_t = RuntimeMode::Auto)]
    pub mode: RuntimeMode,

    /// Enable diagnostic tracing on stderr.
    #[arg(long, global = true)]
    pub verbose: bool,

    #[command(subcommand)]
    pub command: Command,
}

#[derive(Debug, Subcommand)]
pub enum Command {
    /// Generate a deep-research article from GitHub URLs / owner/repo shorthands (or title + prompt).
    #[command(aliases = ["gen", "add"])]
    Generate(GenerateArgs),

    /// Manage research topics.
    Topics(TopicsArgs),

    /// Inspect and control background jobs.
    Jobs(JobsArgs),

    /// Read, search, star, or delete articles.
    Articles(ArticlesArgs),

    /// Search articles and notes via SQLite FTS5.
    Search(SearchArgs),

    /// Print workspace taxonomy (topics & tags).
    Taxonomy,

    /// Manage article notes, Q&A, commentary, and promotion.
    Notes(NotesArgs),

    /// Rewrite an existing article in place.
    Rewrite(RewriteArgs),

    /// Export articles or notes.
    Export(ExportArgs),

    /// Publish articles (Baidu Ku) and manage publish targets/settings.
    Publish(PublishArgs),

    /// Validate content library frontmatter, taxonomy, links, and assets.
    Validate(ValidateArgs),

    /// Rebuild the SQLite FTS5 search index.
    Reindex,

    /// Run scripts/sync-article.mjs for a completed generate_article job.
    Sync { job_id: String },

    /// Inspect configured Harness profiles (secrets redacted).
    Profiles(ProfilesArgs),

    /// Run workspace, DB, daemon, lock, tool, and CLI installation diagnostics.
    Doctor,

    /// Run the local HTTP daemon (and optional embedded worker).
    Serve(ServeArgs),

    /// Install the `ks` CLI symlink (default: ~/.local/bin/ks).
    InstallCli(InstallCliArgs),

    /// Print machine-readable JSON capability manifest for AI agents.
    Schema,
}

#[derive(Clone, Copy, Debug, Default, ValueEnum)]
pub enum IfExistsArg {
    #[default]
    Error,
    Return,
}

#[derive(Debug, Args)]
pub struct WaitFlags {
    /// Wait until the job reaches a terminal state.
    #[arg(long)]
    pub wait: bool,

    /// Emit NDJSON progress events while waiting (implies --wait).
    #[arg(long)]
    pub stream: bool,

    /// Maximum seconds to wait before timing out (exit code 6).
    #[arg(long, value_name = "SECS")]
    pub timeout: Option<u64>,

    /// Request job cancellation if --timeout is reached.
    #[arg(long)]
    pub cancel_on_timeout: bool,

    /// Skip automatic scripts/sync-article.mjs execution on completion.
    #[arg(long)]
    pub no_sync: bool,
}

#[derive(Debug, Args)]
pub struct GenerateArgs {
    /// GitHub repository URLs or `owner/repo` shorthands (max 5).
    #[arg(value_name = "GITHUB_URL")]
    pub repos: Vec<String>,

    #[arg(long)]
    pub title: Option<String>,

    #[arg(long, conflicts_with_all = ["prompt_file", "prompt_stdin"])]
    pub prompt: Option<String>,

    #[arg(long, value_name = "PATH", conflicts_with_all = ["prompt", "prompt_stdin"])]
    pub prompt_file: Option<PathBuf>,

    #[arg(long, conflicts_with_all = ["prompt", "prompt_file"])]
    pub prompt_stdin: bool,

    #[arg(long, default_value = "deep-research-default")]
    pub profile: String,

    /// Suggested topic ID (repeatable, max 3).
    #[arg(long = "topic", value_name = "TOPIC_ID")]
    pub topics: Vec<String>,

    /// Suggested tag ID (repeatable, max 5).
    #[arg(long = "tag", value_name = "TAG_ID")]
    pub tags: Vec<String>,

    /// Save as backlog topic without enqueueing a job.
    #[arg(long)]
    pub backlog: bool,

    /// Behavior when a conflicting article/job/topic already exists.
    #[arg(long, value_enum, default_value_t = IfExistsArg::Error)]
    pub if_exists: IfExistsArg,

    /// Optional custom idempotency key.
    #[arg(long)]
    pub idempotency_key: Option<String>,

    #[command(flatten)]
    pub wait: WaitFlags,
}

#[derive(Debug, Args)]
pub struct TopicsArgs {
    #[command(subcommand)]
    pub command: TopicsCommand,
}

#[derive(Debug, Subcommand)]
pub enum TopicsCommand {
    /// List topics.
    List {
        #[arg(long)]
        status: Option<String>,
    },
    /// Enqueue a backlog or failed topic for generation.
    Enqueue {
        topic_id: String,
        #[command(flatten)]
        wait: WaitFlags,
    },
}

#[derive(Debug, Args)]
pub struct JobsArgs {
    #[command(subcommand)]
    pub command: JobsCommand,
}

#[derive(Debug, Subcommand)]
pub enum JobsCommand {
    /// List jobs.
    List {
        #[arg(long)]
        status: Option<String>,
        #[arg(long)]
        limit: Option<usize>,
    },
    /// Get a job and its logs.
    Get { job_id: String },
    /// Read or follow job logs.
    Logs {
        job_id: String,
        #[arg(long)]
        follow: bool,
        #[arg(long)]
        since_id: Option<i64>,
        #[arg(long)]
        limit: Option<usize>,
    },
    /// Wait for a job to finish (runs inline when offline and worker.lock is free).
    Wait {
        job_id: String,
        #[arg(long)]
        stream: bool,
        #[arg(long, value_name = "SECS")]
        timeout: Option<u64>,
        #[arg(long)]
        cancel_on_timeout: bool,
        #[arg(long)]
        no_sync: bool,
    },
    /// Cancel a queued or running job.
    Cancel { job_id: String },
    /// Retry a failed or cancelled job.
    Retry {
        job_id: String,
        #[arg(long)]
        profile: Option<String>,
        #[arg(long, conflicts_with = "prompt_file")]
        prompt: Option<String>,
        #[arg(long, value_name = "PATH", conflicts_with = "prompt")]
        prompt_file: Option<PathBuf>,
        #[command(flatten)]
        wait: WaitFlags,
    },
    /// Move a queued job priority up or down.
    Move {
        job_id: String,
        #[arg(value_enum)]
        direction: MoveDirection,
    },
    /// Delete a finished job record (requires --yes).
    Delete {
        job_id: String,
        #[arg(long)]
        yes: bool,
    },
}

#[derive(Clone, Copy, Debug, ValueEnum)]
pub enum MoveDirection {
    Up,
    Down,
}

#[derive(Debug, Args)]
pub struct ArticlesArgs {
    #[command(subcommand)]
    pub command: ArticlesCommand,
}

#[derive(Debug, Subcommand)]
pub enum ArticlesCommand {
    /// List published articles with optional filters and pagination.
    List {
        #[arg(long = "topic")]
        topics: Vec<String>,
        #[arg(long = "tag")]
        tags: Vec<String>,
        #[arg(long)]
        starred: bool,
        #[arg(long)]
        notes: bool,
        #[arg(long)]
        page: Option<usize>,
        #[arg(long)]
        page_size: Option<usize>,
    },
    /// Read an article or a selected part of it.
    Get {
        slug: String,
        #[arg(long, value_enum, default_value_t = ArticlePart::Full)]
        part: ArticlePart,
    },
    /// Star or unstar an article.
    Star {
        slug: String,
        #[arg(long)]
        off: bool,
    },
    /// Delete an article to .data/trash/ (requires --yes).
    Delete {
        slug: String,
        #[arg(long)]
        yes: bool,
    },
}

#[derive(Clone, Copy, Debug, Default, ValueEnum)]
pub enum ArticlePart {
    #[default]
    Full,
    Meta,
    Markdown,
    Plain,
    Html,
    Headings,
    Blocks,
    Related,
}

#[derive(Debug, Args)]
pub struct SearchArgs {
    /// Full-text search query.
    pub query: Option<String>,
    #[arg(long = "topic")]
    pub topics: Vec<String>,
    #[arg(long = "tag")]
    pub tags: Vec<String>,
    #[arg(long)]
    pub starred: bool,
    #[arg(long)]
    pub notes: bool,
    #[arg(long)]
    pub page: Option<usize>,
    #[arg(long)]
    pub page_size: Option<usize>,
}

#[derive(Debug, Args)]
pub struct NotesArgs {
    #[command(subcommand)]
    pub command: NotesCommand,
}

#[derive(Clone, Copy, Debug, Default, ValueEnum)]
pub enum NoteKindArg {
    #[default]
    Note,
    Question,
}

#[derive(Clone, Copy, Debug, ValueEnum)]
pub enum NoteStatusArg {
    Open,
    Queued,
    Answered,
    Resolved,
}

#[derive(Clone, Copy, Debug, ValueEnum)]
pub enum SnippetKindArg {
    Paragraph,
    Heading,
    Code,
    Quote,
    ListItem,
    Table,
}

#[derive(Debug, Subcommand)]
pub enum NotesCommand {
    /// List notes and replies for an article.
    List { slug: String },
    /// Create a note or question on an article.
    Create {
        slug: String,
        #[arg(long, value_enum, default_value_t = NoteKindArg::Note)]
        kind: NoteKindArg,
        #[arg(long, conflicts_with_all = ["body_file", "body_stdin"])]
        body: Option<String>,
        #[arg(long, value_name = "PATH", conflicts_with_all = ["body", "body_stdin"])]
        body_file: Option<PathBuf>,
        #[arg(long, conflicts_with_all = ["body", "body_file"])]
        body_stdin: bool,
        #[arg(long)]
        block_id: Option<String>,
        #[arg(long)]
        quote_exact: Option<String>,
        #[arg(long)]
        quote_prefix: Option<String>,
        #[arg(long)]
        quote_suffix: Option<String>,
        #[arg(long)]
        quote_raw: Option<String>,
        #[arg(long, value_enum)]
        snippet_kind: Option<SnippetKindArg>,
        #[arg(long)]
        snippet_language: Option<String>,
        #[arg(long)]
        block_index: Option<i64>,
    },
    /// Update a note body and/or status.
    Update {
        note_id: String,
        #[arg(long, conflicts_with = "body_file")]
        body: Option<String>,
        #[arg(long, value_name = "PATH", conflicts_with = "body")]
        body_file: Option<PathBuf>,
        #[arg(long, value_enum)]
        status: Option<NoteStatusArg>,
    },
    /// Append a user reply to a note thread.
    Reply {
        note_id: String,
        #[arg(long, conflicts_with = "body_file")]
        body: Option<String>,
        #[arg(long, value_name = "PATH", conflicts_with = "body")]
        body_file: Option<PathBuf>,
    },
    /// Re-anchor a note to the current article markdown.
    Reanchor { note_id: String },
    /// Delete a note (requires --yes).
    Delete {
        note_id: String,
        #[arg(long)]
        yes: bool,
    },
    /// Enqueue Q&A (or code commentary) for a note.
    Ask {
        note_id: String,
        #[arg(long)]
        question: Option<String>,
        #[arg(long)]
        commentary: bool,
        #[arg(long)]
        profile: Option<String>,
        #[arg(long)]
        wait: bool,
        #[arg(long)]
        stream: bool,
        #[arg(long, value_name = "SECS")]
        timeout: Option<u64>,
        #[arg(long)]
        cancel_on_timeout: bool,
    },
    /// Promote a note thread into a deep-research article generation job.
    Promote {
        note_id: String,
        #[arg(long)]
        profile: Option<String>,
        #[arg(long)]
        wait: bool,
        #[arg(long)]
        stream: bool,
        #[arg(long, value_name = "SECS")]
        timeout: Option<u64>,
        #[arg(long)]
        cancel_on_timeout: bool,
    },
}

#[derive(Debug, Args)]
pub struct RewriteArgs {
    pub slug: String,

    #[arg(long, conflicts_with_all = ["instruction_file", "instruction_stdin"])]
    pub instruction: Option<String>,

    #[arg(long, value_name = "PATH", conflicts_with_all = ["instruction", "instruction_stdin"])]
    pub instruction_file: Option<PathBuf>,

    #[arg(long, conflicts_with_all = ["instruction", "instruction_file"])]
    pub instruction_stdin: bool,

    #[arg(long = "note-id")]
    pub note_ids: Vec<String>,

    #[arg(long)]
    pub no_replies: bool,

    #[arg(long)]
    pub no_deepwiki: bool,

    #[arg(long)]
    pub resolve_notes: bool,

    #[arg(long)]
    pub clear_notes: bool,

    #[arg(long, default_value = "deep-research-default")]
    pub profile: String,

    #[command(flatten)]
    pub wait: WaitFlags,
}

#[derive(Debug, Args)]
pub struct ExportArgs {
    #[command(subcommand)]
    pub command: ExportCommand,
}

#[derive(Clone, Copy, Debug, ValueEnum)]
pub enum ExportTargetArg {
    #[value(name = "wechat-mp")]
    WechatMp,
    #[value(name = "x-article")]
    XArticle,
}

#[derive(Debug, Subcommand)]
pub enum ExportCommand {
    /// List export targets and local capabilities.
    Targets,
    /// Prepare article payload (markdown, base64 assets, mermaid blocks) for export.
    Prepare {
        slug: String,
        #[arg(long, value_enum)]
        target: ExportTargetArg,
        #[arg(long, value_name = "PATH")]
        output: Option<PathBuf>,
    },
    /// Export notes (all or filtered by slug).
    Notes {
        #[arg(long)]
        slug: Option<String>,
        #[arg(long, value_name = "PATH")]
        output: Option<PathBuf>,
    },
}

#[derive(Debug, Args)]
pub struct PublishArgs {
    #[command(subcommand)]
    pub command: PublishCommand,
}

#[derive(Debug, Subcommand)]
pub enum PublishCommand {
    /// Baidu Ku publish commands.
    Ku(PublishKuArgs),
    /// Get/set saved remote publish targets for an article.
    Targets(PublishTargetsArgs),
    /// Get/set workspace publish settings.
    Settings(PublishSettingsArgs),
}

#[derive(Debug, Args)]
pub struct PublishKuArgs {
    #[command(subcommand)]
    pub command: PublishKuCommand,
}

#[derive(Clone, Copy, Debug, ValueEnum)]
pub enum PublishModeArg {
    Create,
    Update,
}

#[derive(Debug, Args)]
pub struct KuPublishFlags {
    /// Publish mode (create or update); inferred from --doc-id if omitted.
    #[arg(long = "publish-mode", value_enum)]
    pub publish_mode: Option<PublishModeArg>,
    #[arg(long)]
    pub doc_id: Option<String>,
    #[arg(long)]
    pub title: Option<String>,
    #[arg(long)]
    pub repo_id: Option<String>,
    #[arg(long)]
    pub parent_doc_id: Option<String>,
    #[arg(long)]
    pub username: Option<String>,
    #[arg(long = "note-id")]
    pub note_ids: Vec<String>,
    #[arg(long)]
    pub no_notes: bool,
    #[arg(long)]
    pub no_replies: bool,
    #[arg(long)]
    pub confirm_diagram_overwrite: bool,
    #[arg(long)]
    pub reuse_existing_images: bool,
    #[arg(long)]
    pub ku_bin_path: Option<String>,
}

#[derive(Debug, Subcommand)]
pub enum PublishKuCommand {
    /// Run Baidu Ku offline/online preflight check for an article.
    Preflight {
        slug: String,
        #[command(flatten)]
        flags: KuPublishFlags,
    },
    /// Enqueue Baidu Ku publish job for an article.
    Run {
        slug: String,
        #[command(flatten)]
        flags: KuPublishFlags,
        #[arg(long)]
        wait: bool,
        #[arg(long)]
        stream: bool,
        #[arg(long, value_name = "SECS")]
        timeout: Option<u64>,
        #[arg(long)]
        cancel_on_timeout: bool,
    },
}

#[derive(Debug, Args)]
pub struct PublishTargetsArgs {
    #[command(subcommand)]
    pub command: PublishTargetsCommand,
}

#[derive(Debug, Subcommand)]
pub enum PublishTargetsCommand {
    /// Get saved publish targets for an article.
    Get { slug: String },
    /// Upsert a saved publish target record for an article.
    Set {
        slug: String,
        target: String,
        #[arg(long)]
        remote_id: String,
        #[arg(long)]
        remote_url: Option<String>,
        #[arg(long)]
        repo_id: Option<String>,
        #[arg(long)]
        parent_doc_id: Option<String>,
    },
}

#[derive(Debug, Args)]
pub struct PublishSettingsArgs {
    #[command(subcommand)]
    pub command: PublishSettingsCommand,
}

#[derive(Debug, Subcommand)]
pub enum PublishSettingsCommand {
    /// Get publish settings and detected Ku environment.
    Get,
    /// Set publish settings (rejects secret fields).
    Set {
        #[arg(long)]
        uuap_username: Option<String>,
        #[arg(long)]
        ku_repo_id: Option<String>,
        #[arg(long)]
        ku_parent_doc_id: Option<String>,
        #[arg(long)]
        ku_bin_path: Option<String>,
        #[arg(long)]
        json_input: Option<String>,
    },
}

#[derive(Debug, Args)]
pub struct ValidateArgs {
    /// Treat stale cross-article links and repairable frontmatter warnings as failures.
    #[arg(long)]
    pub strict: bool,
}

#[derive(Debug, Args)]
pub struct ProfilesArgs {
    #[command(subcommand)]
    pub command: ProfilesCommand,
}

#[derive(Debug, Subcommand)]
pub enum ProfilesCommand {
    /// List configured Harness profiles (secrets redacted).
    List,
    /// Show a single Harness profile (secrets redacted).
    Show { profile_id: String },
}

#[derive(Debug, Args)]
pub struct ServeArgs {
    /// TCP port to bind on 127.0.0.1 (0 = ephemeral or KNOWLEDGE_SEA_PORT).
    #[arg(long)]
    pub port: Option<u16>,
    /// Do not start the embedded background worker.
    #[arg(long)]
    pub no_worker: bool,
}

#[derive(Debug, Args)]
pub struct InstallCliArgs {
    /// Target directory for the `ks` symlink (default: ~/.local/bin).
    #[arg(long, value_name = "DIR")]
    pub bin_dir: Option<PathBuf>,
    /// Executable path to symlink to (default: /Applications/KS.app/Contents/MacOS/knowledge-sea if present, else current exe).
    #[arg(long, value_name = "PATH")]
    pub target: Option<PathBuf>,
    /// Overwrite an existing file or mismatched symlink at <bin_dir>/ks.
    #[arg(long)]
    pub force: bool,
}
