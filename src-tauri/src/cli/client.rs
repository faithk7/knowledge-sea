use super::output::CliError;
use crate::app_state::AppState;
use crate::services::runtime::{probe_daemon, HealthResponse, RuntimeInfo};
use crate::workspace::{resolve_frontend_dir, resolve_workspace_root_strict};
use clap::ValueEnum;
use reqwest::Method;
use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, ValueEnum)]
pub enum RuntimeMode {
    #[default]
    Auto,
    Client,
    Direct,
}

#[derive(Clone)]
pub struct DaemonClient {
    pub info: RuntimeInfo,
    pub health: HealthResponse,
    http: reqwest::Client,
}

impl DaemonClient {
    pub fn new(info: RuntimeInfo, health: HealthResponse) -> Result<Self, CliError> {
        let http = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| CliError::runtime(format!("创建 HTTP 客户端失败：{e}")))?;
        Ok(Self { info, health, http })
    }

    pub fn base_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.info.port)
    }

    pub async fn get_json(&self, path: &str) -> Result<Value, CliError> {
        self.request_json::<()>(Method::GET, path, None).await
    }

    pub async fn post_empty(&self, path: &str) -> Result<Value, CliError> {
        self.request_json::<()>(Method::POST, path, None).await
    }

    pub async fn post_json<T: Serialize>(&self, path: &str, body: &T) -> Result<Value, CliError> {
        self.request_json(Method::POST, path, Some(body)).await
    }

    pub async fn patch_json<T: Serialize>(&self, path: &str, body: &T) -> Result<Value, CliError> {
        self.request_json(Method::PATCH, path, Some(body)).await
    }

    pub async fn put_json<T: Serialize>(&self, path: &str, body: &T) -> Result<Value, CliError> {
        self.request_json(Method::PUT, path, Some(body)).await
    }

    pub async fn delete_json(&self, path: &str) -> Result<Value, CliError> {
        let url = format!("{}{}", self.base_url(), path);
        let response = self
            .http
            .delete(&url)
            .header("x-knowledge-sea-mutation", "1")
            .send()
            .await
            .map_err(|e| CliError::runtime(format!("请求守护进程失败 ({url})：{e}")))?;
        let status = response.status().as_u16();
        let text = response
            .text()
            .await
            .map_err(|e| CliError::runtime(format!("读取响应失败：{e}")))?;
        if !(200..300).contains(&status) {
            return Err(CliError::from_http(status, &text));
        }
        if text.trim().is_empty() {
            Ok(serde_json::json!({ "ok": true }))
        } else {
            serde_json::from_str(&text)
                .map_err(|e| CliError::runtime(format!("解析 JSON 响应失败：{e}")))
        }
    }

    async fn request_json<T: Serialize>(
        &self,
        method: Method,
        path: &str,
        body: Option<&T>,
    ) -> Result<Value, CliError> {
        let url = format!("{}{}", self.base_url(), path);
        let is_mutation = matches!(
            method,
            Method::POST | Method::PUT | Method::PATCH | Method::DELETE
        );
        let mut req = self.http.request(method, &url);
        if is_mutation {
            req = req.header("x-knowledge-sea-mutation", "1");
        }
        if let Some(body) = body {
            req = req.json(body);
        }
        let response = req
            .send()
            .await
            .map_err(|e| CliError::runtime(format!("请求守护进程失败 ({url})：{e}")))?;
        let status = response.status().as_u16();
        let text = response
            .text()
            .await
            .map_err(|e| CliError::runtime(format!("读取响应失败：{e}")))?;
        if !(200..300).contains(&status) {
            return Err(CliError::from_http(status, &text));
        }
        if text.trim().is_empty() {
            return Ok(serde_json::json!({ "ok": true }));
        }
        serde_json::from_str(&text)
            .map_err(|e| CliError::runtime(format!("解析 JSON 响应失败：{e}")))
    }
}

pub enum Backend {
    Http {
        root: PathBuf,
        client: DaemonClient,
    },
    Direct {
        root: PathBuf,
        state: AppState,
    },
}

impl Backend {
    pub fn workspace_root(&self) -> &Path {
        match self {
            Self::Http { root, .. } | Self::Direct { root, .. } => root,
        }
    }

    pub fn is_http(&self) -> bool {
        matches!(self, Self::Http { .. })
    }
}

pub fn resolve_workspace(explicit: Option<&Path>) -> Result<PathBuf, CliError> {
    resolve_workspace_root_strict(explicit).map_err(CliError::from)
}

pub async fn resolve_backend(
    explicit_workspace: Option<&Path>,
    mode: RuntimeMode,
) -> Result<Backend, CliError> {
    let root = resolve_workspace(explicit_workspace)?;
    match mode {
        RuntimeMode::Direct => {
            let state = open_direct_state(&root)?;
            Ok(Backend::Direct { root, state })
        }
        RuntimeMode::Client => {
            let Some((info, health)) = probe_daemon(&root).await else {
                return Err(CliError::runtime(format!(
                    "未检测到运行中的 Knowledge Sea 守护进程（workspace={}）；请启动 KS.app / `ks serve`，或使用 `--mode auto|direct`",
                    root.display()
                )));
            };
            Ok(Backend::Http {
                root,
                client: DaemonClient::new(info, health)?,
            })
        }
        RuntimeMode::Auto => {
            if let Some((info, health)) = probe_daemon(&root).await {
                Ok(Backend::Http {
                    root,
                    client: DaemonClient::new(info, health)?,
                })
            } else {
                let state = open_direct_state(&root)?;
                Ok(Backend::Direct { root, state })
            }
        }
    }
}

pub fn open_direct_state(root: &Path) -> Result<AppState, CliError> {
    let frontend_dir = resolve_frontend_dir(root, None);
    let state = AppState::open(root.to_path_buf(), frontend_dir, 0).map_err(CliError::from)?;
    Ok(state)
}

pub fn encode_path_segment(value: &str) -> String {
    percent_encoding::utf8_percent_encode(value, percent_encoding::NON_ALPHANUMERIC).to_string()
}
