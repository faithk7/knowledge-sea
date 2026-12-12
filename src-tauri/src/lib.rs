pub mod app_state;
pub mod content;
pub mod domain;
pub mod server;
pub mod store;
pub mod workspace;

pub mod harness;
pub mod qa;
pub mod rewrite;
pub mod worker;

use app_state::AppState;
use std::sync::Mutex;
use tauri::Manager;
use tokio_util::sync::CancellationToken;

struct DesktopServices {
    shutdown: CancellationToken,
    server: Mutex<Option<server::ServerHandle>>,
    worker: Mutex<Option<worker::WorkerHandle>>,
}

fn is_local_webview_url(url: &tauri::Url, local_port: u16) -> bool {
    let scheme = url.scheme();
    if matches!(scheme, "about" | "data" | "blob") {
        return true;
    }
    matches!(scheme, "http" | "https")
        && matches!(url.host_str(), Some("127.0.0.1" | "localhost"))
        && url.port_or_known_default() == Some(local_port)
}

fn open_in_external_browser(url: &str) {
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = std::process::Command::new("open");
        c.arg(url);
        c
    };
    #[cfg(target_os = "linux")]
    let mut cmd = {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(url);
        c
    };
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = std::process::Command::new("cmd");
        c.args(["/C", "start", "", url]);
        c
    };
    if let Err(error) = cmd.spawn() {
        tracing::warn!(url = %url, error = %error, "failed to open external url in system browser");
    }
}

fn headless_requested() -> bool {
    std::env::var("KNOWLEDGE_SEA_HEADLESS").ok().as_deref() == Some("1")
        || std::env::args().any(|arg| arg == "--headless")
}

fn run_headless() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("failed to build Tokio runtime");
    runtime.block_on(async {
        let workspace_root = workspace::resolve_workspace_root();
        let frontend_dir = workspace::resolve_frontend_dir(&workspace_root, None);
        tracing::info!(workspace = %workspace_root.display(), frontend = %frontend_dir.display(), "resolved desktop paths");
        let state = AppState::open(
            workspace_root.clone(),
            frontend_dir,
            server::configured_port(),
        )
        .expect("failed to open application state");
        if let Err(error) = state.sync_search_index() {
            tracing::warn!("初始搜索索引同步失败（将继续启动）：{error}");
        }
        let shutdown = CancellationToken::new();
        let worker = worker::start_worker(
            workspace_root,
            state.state.clone(),
            state.queue.clone(),
            shutdown.clone(),
        );
        let server = server::start_server(state, shutdown.clone())
            .await
            .expect("failed to start embedded server");
        println!("KNOWLEDGE_SEA_URL=http://{}", server.addr);
        let _ = tokio::signal::ctrl_c().await;
        shutdown.cancel();
        server.shutdown().await;
        worker.shutdown().await;
    });
}

pub fn run() {
    let _ = tracing_subscriber::fmt().try_init();
    if headless_requested() {
        run_headless();
        return;
    }

    let app = tauri::Builder::default()
        .setup(|app| {
            let resource_dir = app.path().resource_dir().ok();
            let workspace_root = workspace::resolve_workspace_root();
            let frontend_dir =
                workspace::resolve_frontend_dir(&workspace_root, resource_dir.as_deref());
            tracing::info!(workspace = %workspace_root.display(), frontend = %frontend_dir.display(), "resolved desktop paths");
            let state = AppState::open(
                workspace_root.clone(),
                frontend_dir,
                server::configured_port(),
            )?;
            if let Err(error) = state.sync_search_index() {
                tracing::warn!("初始搜索索引同步失败（将继续启动）：{error}");
            }

            let shutdown = CancellationToken::new();
            let startup_shutdown = shutdown.clone();
            let startup_state = state.clone();
            let startup_root = workspace_root.clone();
            let (worker_handle, server_handle) = tauri::async_runtime::block_on(async move {
                let worker_handle = worker::start_worker(
                    startup_root,
                    startup_state.state.clone(),
                    startup_state.queue.clone(),
                    startup_shutdown.clone(),
                );
                let server_handle = server::start_server(startup_state, startup_shutdown).await?;
                Ok::<_, crate::domain::DomainError>((worker_handle, server_handle))
            })?;
            let local_port = server_handle.addr.port();
            let url = format!("http://{}", server_handle.addr);
            app.manage(DesktopServices {
                shutdown,
                server: Mutex::new(Some(server_handle)),
                worker: Mutex::new(Some(worker_handle)),
            });
            tauri::WebviewWindowBuilder::new(
                app,
                "main",
                tauri::WebviewUrl::External(url.parse()?),
            )
            .title("KS")
            .accept_first_mouse(true)
            .inner_size(1200.0, 820.0)
            .min_inner_size(760.0, 520.0)
            .on_navigation(move |nav_url| {
                if is_local_webview_url(nav_url, local_port) {
                    return true;
                }
                if matches!(nav_url.scheme(), "http" | "https" | "mailto") {
                    open_in_external_browser(nav_url.as_str());
                }
                false
            })
            .on_new_window(move |nav_url, _features| {
                if matches!(nav_url.scheme(), "http" | "https" | "mailto") {
                    open_in_external_browser(nav_url.as_str());
                }
                tauri::webview::NewWindowResponse::Deny
            })
            .build()?;
            tracing::info!(url = %url, "desktop shell started");
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build Knowledge Sea desktop app");

    app.run(|app_handle, event| {
        if matches!(
            event,
            tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit
        ) {
            if let Some(services) = app_handle.try_state::<DesktopServices>() {
                services.shutdown.cancel();
                let server = services.server.lock().ok().and_then(|mut slot| slot.take());
                let worker = services.worker.lock().ok().and_then(|mut slot| slot.take());
                if server.is_some() || worker.is_some() {
                    tauri::async_runtime::spawn(async move {
                        if let Some(server) = server {
                            server.shutdown().await;
                        }
                        if let Some(worker) = worker {
                            worker.shutdown().await;
                        }
                    });
                }
            }
        }
    });
}
