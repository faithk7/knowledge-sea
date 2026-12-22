use crate::domain::{DomainError, DomainResult};
use crate::services::lock::{acquire_exclusive_lock, runtime_lock_path};
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;
use uuid::Uuid;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeInfo {
    pub version: String,
    pub pid: u32,
    pub workspace_root: String,
    pub host: String,
    pub port: u16,
    pub url: String,
    pub started_at: String,
    pub instance_id: String,
    pub worker_enabled: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub ok: bool,
    pub version: String,
    pub pid: u32,
    pub workspace_root: String,
    pub port: u16,
    pub worker_concurrency: usize,
    pub active_jobs: usize,
}

pub fn runtime_file_path(root: &Path) -> PathBuf {
    root.join(".data/runtime.json")
}

pub fn canonical_workspace_root(root: &Path) -> PathBuf {
    fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf())
}

pub fn write_runtime_info(root: &Path, info: &RuntimeInfo) -> DomainResult<()> {
    let data_dir = root.join(".data");
    fs::create_dir_all(&data_dir)?;
    let _guard = acquire_exclusive_lock(&runtime_lock_path(root))?;
    let target = runtime_file_path(root);
    let temp = data_dir.join(format!(".runtime-{}-{}.tmp", info.pid, Uuid::new_v4()));
    let bytes = serde_json::to_vec_pretty(info)?;
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let write_res = (|| -> std::io::Result<()> {
        let mut file = options.open(&temp)?;
        file.write_all(&bytes)?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temp, &target)
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&temp);
        return Err(DomainError::Internal(format!(
            "写入 runtime.json 失败 {}: {err}",
            target.display()
        )));
    }
    Ok(())
}

pub fn read_runtime_info(root: &Path) -> Option<RuntimeInfo> {
    let text = fs::read_to_string(runtime_file_path(root)).ok()?;
    serde_json::from_str(&text).ok()
}

/// Remove `.data/runtime.json` only if it still belongs to `(instance_id, pid)`.
pub fn cleanup_runtime_info(root: &Path, instance_id: &str, pid: u32) {
    let target = runtime_file_path(root);
    if !target.exists() {
        return;
    }
    let _guard = acquire_exclusive_lock(&runtime_lock_path(root)).ok();
    let Some(current) = read_runtime_info(root) else {
        return;
    };
    if current.instance_id == instance_id && current.pid == pid {
        let _ = fs::remove_file(&target);
    }
}

pub struct RuntimeGuard {
    root: PathBuf,
    instance_id: String,
    pid: u32,
    cleaned: bool,
}

impl RuntimeGuard {
    pub fn register(root: &Path, info: &RuntimeInfo) -> DomainResult<Self> {
        write_runtime_info(root, info)?;
        Ok(Self {
            root: root.to_path_buf(),
            instance_id: info.instance_id.clone(),
            pid: info.pid,
            cleaned: false,
        })
    }

    pub fn cleanup_now(&mut self) {
        if !self.cleaned {
            self.cleaned = true;
            cleanup_runtime_info(&self.root, &self.instance_id, self.pid);
        }
    }
}

impl Drop for RuntimeGuard {
    fn drop(&mut self) {
        self.cleanup_now();
    }
}

pub fn build_runtime_info(
    root: &Path,
    host: &str,
    port: u16,
    worker_enabled: bool,
) -> RuntimeInfo {
    let canonical = canonical_workspace_root(root);
    RuntimeInfo {
        version: env!("CARGO_PKG_VERSION").to_string(),
        pid: std::process::id(),
        workspace_root: canonical.to_string_lossy().into_owned(),
        host: host.to_string(),
        port,
        url: format!("http://{host}:{port}"),
        started_at: crate::store::db::now_iso(),
        instance_id: Uuid::new_v4().to_string(),
        worker_enabled,
    }
}

pub async fn probe_daemon(root: &Path) -> Option<(RuntimeInfo, HealthResponse)> {
    let info = read_runtime_info(root)?;
    if info.port == 0 {
        return None;
    }
    let expected_root = canonical_workspace_root(root);
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_millis(1500))
        .build()
        .ok()?;
    let url = format!("http://127.0.0.1:{}/api/health", info.port);
    let response = client.get(&url).send().await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    let health: HealthResponse = response.json().await.ok()?;
    if !health.ok || health.pid != info.pid {
        return None;
    }
    let reported_root = canonical_workspace_root(Path::new(&health.workspace_root));
    if reported_root != expected_root {
        return None;
    }
    Some((info, health))
}
