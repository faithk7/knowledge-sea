pub mod args;
pub mod client;
pub mod commands;
pub mod output;
pub mod schema;
pub mod wait;

use args::{Cli, Command};
use clap::{error::ErrorKind, Parser};
use commands::CliContext;
use output::{
    emit_error, infer_raw_output_format, resolve_output_format, CliError, EXIT_OK, EXIT_USAGE,
};
use tracing_subscriber::EnvFilter;

pub fn init_tracing_stderr(default_level: &str) {
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new(default_level));
    let _ = tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(filter)
        .try_init();
}

pub fn should_launch_gui(args: &[String]) -> bool {
    if std::env::var("KNOWLEDGE_SEA_HEADLESS").ok().as_deref() == Some("1") {
        return false;
    }
    args.len() <= 1 || args[1..].iter().all(|arg| arg.starts_with("-psn_"))
}

pub fn headless_requested(args: &[String]) -> bool {
    std::env::var("KNOWLEDGE_SEA_HEADLESS").ok().as_deref() == Some("1")
        || args.iter().skip(1).any(|arg| arg == "--headless")
}

/// Dispatch CLI or headless invocations before initializing Tauri/WebView.
/// Returns `Some(exit_code)` when handled, or `None` to launch the desktop GUI.
pub fn dispatch_from_env() -> Option<i32> {
    let args: Vec<String> = std::env::args().collect();
    if headless_requested(&args) {
        init_tracing_stderr("info");
        return Some(run_headless());
    }
    if should_launch_gui(&args) {
        return None;
    }
    Some(run_cli_args(&args))
}

fn run_headless() -> i32 {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("failed to build Tokio runtime");
    let workspace_root = crate::workspace::resolve_workspace_root();
    let frontend_dir = crate::workspace::resolve_frontend_dir(&workspace_root, None);
    let port = crate::server::configured_port();
    match runtime.block_on(commands::ops::serve_with_options(
        workspace_root,
        frontend_dir,
        port,
        true,
    )) {
        Ok(()) => EXIT_OK,
        Err(err) => {
            eprintln!("error[{}]: {}", err.code, err.message);
            err.exit_code
        }
    }
}

pub fn run_cli_args(args: &[String]) -> i32 {
    let cli = match Cli::try_parse_from(args) {
        Ok(cli) => cli,
        Err(err) => {
            if matches!(err.kind(), ErrorKind::DisplayHelp | ErrorKind::DisplayVersion) {
                let _ = err.print();
                return EXIT_OK;
            }
            let format = infer_raw_output_format(args);
            let cli_err = CliError::usage(err.to_string().trim().to_string());
            if format.is_machine() {
                emit_error(&cli_err, format);
            } else {
                let _ = err.print();
            }
            return EXIT_USAGE;
        }
    };

    if cli.verbose || std::env::var_os("RUST_LOG").is_some() {
        let level = if cli.verbose { "info" } else { "error" };
        init_tracing_stderr(level);
    }

    let format = resolve_output_format(cli.format, cli.json);
    let ctx = CliContext::from_cli(&cli, format);
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("failed to build Tokio runtime");
    match runtime.block_on(execute_command(&ctx, &cli.command)) {
        Ok(()) => EXIT_OK,
        Err(err) => {
            emit_error(&err, format);
            err.exit_code
        }
    }
}

async fn execute_command(ctx: &CliContext<'_>, command: &Command) -> Result<(), CliError> {
    match command {
        Command::Generate(args) => commands::topics::run_generate(ctx, args).await,
        Command::Topics(args) => commands::topics::run_topics(ctx, args).await,
        Command::Jobs(args) => commands::jobs::run_jobs(ctx, args).await,
        Command::Articles(args) => commands::articles::run_articles(ctx, args).await,
        Command::Search(args) => commands::articles::run_search(ctx, args).await,
        Command::Taxonomy => commands::articles::run_taxonomy(ctx).await,
        Command::Notes(args) => commands::notes::run_notes(ctx, args).await,
        Command::Rewrite(args) => commands::notes::run_rewrite(ctx, args).await,
        Command::Export(args) => commands::export::run_export(ctx, args).await,
        Command::Publish(args) => commands::export::run_publish(ctx, args).await,
        Command::Validate(args) => commands::ops::run_validate(ctx, args).await,
        Command::Reindex => commands::ops::run_reindex(ctx).await,
        Command::Sync { job_id } => commands::ops::run_sync(ctx, job_id).await,
        Command::Profiles(args) => commands::ops::run_profiles(ctx, args).await,
        Command::Doctor => commands::ops::run_doctor(ctx).await,
        Command::Serve(args) => commands::ops::run_serve(ctx, args).await,
        Command::InstallCli(args) => commands::ops::run_install_cli(ctx, args).await,
        Command::Schema => commands::ops::run_schema(ctx),
    }
}
