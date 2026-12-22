use super::CliContext;
use crate::cli::args::{InstallCliArgs, ProfilesArgs, ProfilesCommand, ServeArgs, ValidateArgs};
use crate::cli::client::{open_direct_state, resolve_workspace};
use crate::cli::output::{emit_result, CliError, EXIT_RUNTIME};
use crate::cli::schema::schema_manifest;
use crate::cli::wait::wait_for_interrupt;
use crate::content::load::load_with_repairs;
use crate::content::publish::{fatal_content_errors, is_nonfatal_stale_cross_article_link_error};
use crate::services::articles::{get_profile_redacted, is_env_configured, list_profiles_redacted};
use crate::services::export::{resolve_ku_bin, resolve_node, resolve_python3};
use crate::services::lock::{content_lock_path, is_lock_held, worker_lock_path};
use crate::services::runtime::{probe_daemon, read_runtime_info, runtime_file_path};
use crate::store::db::database_path;
use crate::workspace::{has_workspace_markers, resolve_frontend_dir, resolve_publish_scripts_dir};
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tokio_util::sync::CancellationToken;

pub async fn run_validate(ctx: &CliContext<'_>, args: &ValidateArgs) -> Result<(), CliError> {
    let root = resolve_workspace(ctx.workspace)?;
    let mut repairs = Vec::new();
    let content = load_with_repairs(&root, &mut repairs);
    let fatal_errors: Vec<String> = fatal_content_errors(&content.errors)
        .into_iter()
        .map(str::to_string)
        .collect();
    let warnings: Vec<String> = content
        .errors
        .iter()
        .filter(|err| is_nonfatal_stale_cross_article_link_error(err))
        .cloned()
        .collect();
    let repair_files: Vec<String> = repairs
        .iter()
        .map(|r| r.file.to_string_lossy().into_owned())
        .collect();
    let failed = !fatal_errors.is_empty()
        || (args.strict && (!warnings.is_empty() || !repair_files.is_empty()));
    let payload = json!({
        "ok": !failed,
        "strict": args.strict,
        "articleCount": content.articles.len(),
        "unpublishedCount": content.unpublished_count,
        "fatalErrors": fatal_errors,
        "warnings": warnings,
        "repairs": repair_files,
    });
    emit_result(
        payload,
        ctx.format,
        |v| {
            let ok = v["ok"].as_bool().unwrap_or(false);
            let mut lines = vec![format!(
                "Validate {}: {} published, {} unpublished, {} fatal, {} warnings, {} repairs",
                if ok { "OK" } else { "FAILED" },
                v["articleCount"].as_u64().unwrap_or(0),
                v["unpublishedCount"].as_u64().unwrap_or(0),
                v["fatalErrors"].as_array().map(Vec::len).unwrap_or(0),
                v["warnings"].as_array().map(Vec::len).unwrap_or(0),
                v["repairs"].as_array().map(Vec::len).unwrap_or(0),
            )];
            for err in v["fatalErrors"].as_array().cloned().unwrap_or_default() {
                if let Some(s) = err.as_str() {
                    lines.push(format!("  ERROR: {s}"));
                }
            }
            for warn in v["warnings"].as_array().cloned().unwrap_or_default() {
                if let Some(s) = warn.as_str() {
                    lines.push(format!("  WARN: {s}"));
                }
            }
            lines.join("\n")
        },
        |v| format!("```json\n{}\n```", serde_json::to_string_pretty(v).unwrap_or_default()),
    )?;
    if failed {
        return Err(CliError {
            code: "validation_failed",
            exit_code: EXIT_RUNTIME,
            message: "内容校验未通过".into(),
            details: None,
            emit_stdout: false,
        });
    }
    Ok(())
}

pub async fn run_reindex(ctx: &CliContext<'_>) -> Result<(), CliError> {
    let root = resolve_workspace(ctx.workspace)?;
    let state = open_direct_state(&root)?;
    let content = state.load_content()?;
    state.state.sync_search_index(&content.articles)?;
    let count = content.articles.len();
    emit_result(
        json!({ "ok": true, "articleCount": count }),
        ctx.format,
        |_| format!("Reindexed {count} articles."),
        |_| format!("Reindexed **{count}** articles."),
    )
}

pub async fn run_sync(ctx: &CliContext<'_>, job_id: &str) -> Result<(), CliError> {
    let root = resolve_workspace(ctx.workspace)?;
    let script = root.join("scripts/sync-article.mjs");
    if !script.is_file() {
        return Err(CliError::not_found(format!(
            "未找到同步脚本：{}",
            script.display()
        )));
    }
    let node = resolve_node();
    let output = tokio::process::Command::new(&node)
        .current_dir(&root)
        .args(["scripts/sync-article.mjs", job_id])
        .output()
        .await
        .map_err(|e| CliError::runtime(format!("执行 sync-article.mjs 失败：{e}")))?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let exit_code = output.status.code().unwrap_or(1);
    if !output.status.success() {
        let message = if !stdout.is_empty() {
            stdout.clone()
        } else if !stderr.is_empty() {
            stderr.clone()
        } else {
            format!("sync-article.mjs 退出码 {exit_code}")
        };
        return Err(CliError {
            code: "sync_failed",
            exit_code: EXIT_RUNTIME,
            message,
            details: Some(json!({
                "jobId": job_id,
                "scriptExitCode": exit_code,
                "stdout": stdout,
                "stderr": stderr,
            })),
            emit_stdout: true,
        });
    }
    emit_result(
        json!({
            "ok": true,
            "jobId": job_id,
            "stdout": stdout,
            "stderr": stderr,
        }),
        ctx.format,
        |v| {
            let msg = v["stdout"].as_str().unwrap_or("");
            if msg.is_empty() {
                format!("Synced job {job_id}.")
            } else {
                msg.to_string()
            }
        },
        |v| {
            let msg = v["stdout"].as_str().unwrap_or("");
            if msg.is_empty() {
                format!("Synced job `{job_id}`.")
            } else {
                msg.to_string()
            }
        },
    )
}

pub async fn run_profiles(ctx: &CliContext<'_>, args: &ProfilesArgs) -> Result<(), CliError> {
    let root = resolve_workspace(ctx.workspace)?;
    match &args.command {
        ProfilesCommand::List => {
            let profiles = list_profiles_redacted(&root)?;
            emit_result(
                json!({ "ok": true, "profiles": profiles, "total": profiles.len() }),
                ctx.format,
                |v| {
                    v["profiles"]
                        .as_array()
                        .cloned()
                        .unwrap_or_default()
                        .iter()
                        .map(|p| {
                            format!(
                                "{}  model={}  backend={}  env={} (configured={})",
                                p["id"].as_str().unwrap_or(""),
                                p["model"].as_str().unwrap_or(""),
                                p["backend"]["id"].as_str().unwrap_or(""),
                                p["backend"]["apiKeyEnv"].as_str().unwrap_or(""),
                                p["backend"]["apiKeyConfigured"].as_bool().unwrap_or(false),
                            )
                        })
                        .collect::<Vec<_>>()
                        .join("\n")
                },
                |v| format!("```json\n{}\n```", serde_json::to_string_pretty(v).unwrap_or_default()),
            )
        }
        ProfilesCommand::Show { profile_id } => {
            let profile = get_profile_redacted(&root, profile_id)?;
            emit_result(
                json!({ "ok": true, "profile": profile }),
                ctx.format,
                |v| serde_json::to_string_pretty(&v["profile"]).unwrap_or_default(),
                |v| format!("```json\n{}\n```", serde_json::to_string_pretty(&v["profile"]).unwrap_or_default()),
            )
        }
    }
}

fn check_tool_exists(program: &str, args: &[&str]) -> bool {
    std::process::Command::new(program)
        .args(args)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

fn inspect_sqlite_readonly(root: &Path) -> Value {
    let db_path = database_path(root);
    if !db_path.is_file() {
        return json!({
            "exists": false,
            "path": db_path.to_string_lossy(),
            "ok": false,
            "note": "数据库尚未创建（首次启动或执行写入/reindex 时创建）",
        });
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let Ok(conn) = Connection::open_with_flags(&db_path, flags) else {
        return json!({
            "exists": true,
            "path": db_path.to_string_lossy(),
            "ok": false,
            "error": "无法以只读方式打开数据库",
        });
    };
    let integrity: String = conn
        .query_row("PRAGMA quick_check", [], |r| r.get(0))
        .unwrap_or_else(|e| format!("error: {e}"));
    let schema_version: i64 = conn
        .query_row("SELECT COALESCE(MAX(version), 0) FROM schema_migrations", [], |r| r.get(0))
        .unwrap_or(0);
    let fts_articles: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM search_fts WHERE entity_type = 'article'",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let active_jobs: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM jobs WHERE status IN ('queued', 'running')",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let ok = integrity == "ok";
    json!({
        "exists": true,
        "path": db_path.to_string_lossy(),
        "ok": ok,
        "integrity": integrity,
        "schemaVersion": schema_version,
        "ftsIndexedArticles": fts_articles,
        "activeJobs": active_jobs,
    })
}

fn default_ks_bin_dir() -> PathBuf {
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default();
    home.join(".local/bin")
}

fn inspect_cli_install() -> Value {
    let ks_path = default_ks_bin_dir().join("ks");
    let meta = std::fs::symlink_metadata(&ks_path);
    match meta {
        Ok(m) if m.file_type().is_symlink() => {
            let target = std::fs::read_link(&ks_path).ok();
            let exists = ks_path.exists();
            json!({
                "path": ks_path.to_string_lossy(),
                "installed": true,
                "isSymlink": true,
                "target": target.map(|p| p.to_string_lossy().into_owned()),
                "targetExists": exists,
            })
        }
        Ok(_) => json!({
            "path": ks_path.to_string_lossy(),
            "installed": true,
            "isSymlink": false,
            "targetExists": true,
        }),
        Err(_) => json!({
            "path": ks_path.to_string_lossy(),
            "installed": false,
            "isSymlink": false,
            "targetExists": false,
        }),
    }
}

pub async fn run_doctor(ctx: &CliContext<'_>) -> Result<(), CliError> {
    let root = resolve_workspace(ctx.workspace)?;
    let markers_ok = has_workspace_markers(&root);
    let sqlite = inspect_sqlite_readonly(&root);
    let content = load_with_repairs(&root, &mut Vec::new());
    let disk_articles = content.articles.len();
    let fts_articles = sqlite
        .get("ftsIndexedArticles")
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let fts_in_sync = sqlite["exists"].as_bool() == Some(true) && fts_articles == disk_articles;

    let runtime_path = runtime_file_path(&root);
    let runtime_info = read_runtime_info(&root);
    let daemon_health = probe_daemon(&root).await;
    let daemon = match daemon_health {
        Some((info, health)) => json!({
            "healthy": true,
            "runtimeFile": runtime_path.to_string_lossy(),
            "pid": info.pid,
            "port": info.port,
            "url": info.url,
            "version": health.version,
            "workerConcurrency": health.worker_concurrency,
            "activeJobs": health.active_jobs,
        }),
        None => json!({
            "healthy": false,
            "runtimeFile": runtime_path.to_string_lossy(),
            "staleRuntimeFile": runtime_info.is_some(),
            "recordedPid": runtime_info.as_ref().map(|r| r.pid),
            "recordedPort": runtime_info.as_ref().map(|r| r.port),
        }),
    };

    let c_lock = content_lock_path(&root);
    let w_lock = worker_lock_path(&root);
    let locks = json!({
        "contentLock": { "path": c_lock.to_string_lossy(), "exists": c_lock.exists(), "held": is_lock_held(&c_lock) },
        "workerLock": { "path": w_lock.to_string_lossy(), "exists": w_lock.exists(), "held": is_lock_held(&w_lock) },
    });

    let profiles = list_profiles_redacted(&root)
        .unwrap_or_default()
        .into_iter()
        .map(|p| {
            json!({
                "id": p.id,
                "adapter": p.adapter,
                "backendId": p.backend.id,
                "backendType": p.backend.backend_type,
                "apiKeyEnv": p.backend.api_key_env,
                "apiKeyConfigured": p.backend.api_key_configured,
                "useDshCredentials": p.backend.use_dsh_credentials,
            })
        })
        .collect::<Vec<_>>();
    let harness_override_set = is_env_configured("DEEPSEEK_HARNESS_COMMAND");

    let node_bin = resolve_node();
    let py_bin = resolve_python3();
    let publish_scripts_dir = resolve_publish_scripts_dir(&root);
    let sync_script = root.join("scripts/sync-article.mjs");
    let ku_bridge = publish_scripts_dir.join("ku_bridge.py");
    let ku_bin = resolve_ku_bin(&Default::default(), None);
    let tools = json!({
        "node": { "path": node_bin, "available": check_tool_exists(&node_bin, &["--version"]) },
        "python3": { "path": py_bin, "available": check_tool_exists(&py_bin, &["--version"]) },
        "syncScript": { "path": sync_script.to_string_lossy(), "exists": sync_script.is_file() },
        "kuBridgeScript": { "path": ku_bridge.to_string_lossy(), "exists": ku_bridge.is_file() },
        "kuCli": { "path": ku_bin.to_string_lossy(), "exists": ku_bin.is_file() },
        "harnessCommandOverrideEnv": "DEEPSEEK_HARNESS_COMMAND",
        "harnessCommandOverrideConfigured": harness_override_set,
    });

    let cli_install = inspect_cli_install();
    let payload = json!({
        "ok": markers_ok && sqlite["ok"].as_bool() != Some(false),
        "workspace": {
            "root": root.to_string_lossy(),
            "markersOk": markers_ok,
            "publishedArticles": disk_articles,
            "contentErrors": content.errors.len(),
        },
        "sqlite": sqlite,
        "fts": {
            "diskArticles": disk_articles,
            "indexedArticles": fts_articles,
            "inSync": fts_in_sync,
        },
        "daemon": daemon,
        "locks": locks,
        "profiles": profiles,
        "tools": tools,
        "cliInstall": cli_install,
    });

    emit_result(
        payload,
        ctx.format,
        |v| {
            format!(
                "Workspace: {} (markersOk={}, articles={})\nSQLite: ok={} (schema={}, ftsInSync={})\nDaemon: healthy={}\nLocks: contentHeld={}, workerHeld={}\nCLI install: installed={} ({})",
                v["workspace"]["root"].as_str().unwrap_or(""),
                v["workspace"]["markersOk"].as_bool().unwrap_or(false),
                v["workspace"]["publishedArticles"].as_u64().unwrap_or(0),
                v["sqlite"]["ok"].as_bool().unwrap_or(false),
                v["sqlite"]["schemaVersion"].as_u64().unwrap_or(0),
                v["fts"]["inSync"].as_bool().unwrap_or(false),
                v["daemon"]["healthy"].as_bool().unwrap_or(false),
                v["locks"]["contentLock"]["held"].as_bool().unwrap_or(false),
                v["locks"]["workerLock"]["held"].as_bool().unwrap_or(false),
                v["cliInstall"]["installed"].as_bool().unwrap_or(false),
                v["cliInstall"]["path"].as_str().unwrap_or(""),
            )
        },
        |v| format!("```json\n{}\n```", serde_json::to_string_pretty(v).unwrap_or_default()),
    )
}

pub async fn run_serve(ctx: &CliContext<'_>, args: &ServeArgs) -> Result<(), CliError> {
    let root = resolve_workspace(ctx.workspace)?;
    let frontend_dir = resolve_frontend_dir(&root, None);
    let port = args
        .port
        .unwrap_or_else(crate::server::configured_port);
    serve_with_options(root, frontend_dir, port, !args.no_worker).await
}

pub async fn serve_with_options(
    workspace_root: PathBuf,
    frontend_dir: PathBuf,
    port: u16,
    enable_worker: bool,
) -> Result<(), CliError> {
    tracing::info!(
        workspace = %workspace_root.display(),
        frontend = %frontend_dir.display(),
        "resolved server paths"
    );
    let state = crate::app_state::AppState::open(workspace_root.clone(), frontend_dir, port)?;
    if let Err(error) = state.sync_search_index() {
        tracing::warn!("初始搜索索引同步失败（将继续启动）：{error}");
    }
    let shutdown = CancellationToken::new();
    let worker = if enable_worker {
        let handle = crate::worker::start_worker(
            workspace_root,
            state.state.clone(),
            state.queue.clone(),
            shutdown.clone(),
        );
        state.set_worker_concurrency(handle.concurrency());
        Some(handle)
    } else {
        state.set_worker_concurrency(0);
        None
    };
    let server = crate::server::start_server(state, shutdown.clone()).await?;
    println!("KNOWLEDGE_SEA_URL=http://{}", server.addr);
    let _ = std::io::Write::flush(&mut std::io::stdout());
    wait_for_interrupt().await;
    shutdown.cancel();
    server.shutdown().await;
    if let Some(worker) = worker {
        worker.shutdown().await;
    }
    Ok(())
}

pub async fn run_install_cli(ctx: &CliContext<'_>, args: &InstallCliArgs) -> Result<(), CliError> {
    let bin_dir = args.bin_dir.clone().unwrap_or_else(default_ks_bin_dir);
    let target = if let Some(explicit) = &args.target {
        explicit.clone()
    } else {
        let app_bin = PathBuf::from("/Applications/KS.app/Contents/MacOS/knowledge-sea");
        if app_bin.is_file() {
            app_bin
        } else {
            std::env::current_exe()?
        }
    };
    if !target.exists() {
        return Err(CliError::not_found(format!(
            "目标可执行文件不存在：{}",
            target.display()
        )));
    }
    std::fs::create_dir_all(&bin_dir)?;
    let link_path = bin_dir.join("ks");
    if let Ok(meta) = std::fs::symlink_metadata(&link_path) {
        let same_target = meta.file_type().is_symlink()
            && std::fs::read_link(&link_path).ok().as_deref() == Some(target.as_path());
        if same_target {
            return emit_result(
                json!({
                    "ok": true,
                    "path": link_path.to_string_lossy(),
                    "target": target.to_string_lossy(),
                    "changed": false,
                }),
                ctx.format,
                |_| format!("ks already linked: {} -> {}", link_path.display(), target.display()),
                |_| format!("`ks` already linked: `{}` -> `{}`", link_path.display(), target.display()),
            );
        }
        if !args.force {
            return Err(CliError::conflict(
                format!(
                    "{} 已存在（如需覆盖请传入 --force）",
                    link_path.display()
                ),
                Some(json!({ "path": link_path.to_string_lossy() })),
            ));
        }
        std::fs::remove_file(&link_path)?;
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(&target, &link_path)?;
    #[cfg(not(unix))]
    return Err(CliError::runtime("当前平台暂不支持自动创建 ks 符号链接"));
    emit_result(
        json!({
            "ok": true,
            "path": link_path.to_string_lossy(),
            "target": target.to_string_lossy(),
            "changed": true,
        }),
        ctx.format,
        |_| format!("Installed ks: {} -> {}", link_path.display(), target.display()),
        |_| format!("Installed `ks`: `{}` -> `{}`", link_path.display(), target.display()),
    )
}

pub fn run_schema(ctx: &CliContext<'_>) -> Result<(), CliError> {
    let manifest = schema_manifest();
    emit_result(
        manifest,
        ctx.format,
        |v| serde_json::to_string_pretty(v).unwrap_or_default(),
        |v| format!("```json\n{}\n```", serde_json::to_string_pretty(v).unwrap_or_default()),
    )
}
