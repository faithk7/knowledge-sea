use crate::domain::{DomainError, DomainResult};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

pub fn has_workspace_markers(path: &Path) -> bool {
    path.join("content/taxonomy.yml").is_file() && path.join("config/profiles.yml").is_file()
}

fn validate_workspace_dir(path: &Path) -> DomainResult<PathBuf> {
    if !path.is_dir() {
        return Err(DomainError::BadRequest(format!(
            "工作区目录不存在：{}",
            path.display()
        )));
    }
    if !has_workspace_markers(path) {
        return Err(DomainError::BadRequest(format!(
            "目录不是有效的 Knowledge Sea 工作区（缺少 content/taxonomy.yml 或 config/profiles.yml）：{}",
            path.display()
        )));
    }
    Ok(fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf()))
}

fn nearest_marked_ancestor(start: PathBuf) -> Option<PathBuf> {
    for ancestor in start.ancestors() {
        if has_workspace_markers(ancestor) {
            return Some(ancestor.to_path_buf());
        }
    }
    None
}

fn home_dir() -> Option<PathBuf> {
    env::var_os("HOME").map(PathBuf::from)
}

fn ensure_fallback_skeleton(root: &Path) {
    for dir in ["content/articles", ".data", "public/media", "config"] {
        let _ = fs::create_dir_all(root.join(dir));
    }
    if !root.join("content/taxonomy.yml").exists() {
        let _ = fs::write(root.join("content/taxonomy.yml"), "topics: []\ntags: []\n");
    }
    if !root.join("config/profiles.yml").exists() {
        let _ = fs::write(
            root.join("config/profiles.yml"),
            "profiles:\n  deep-research-default:\n    adapter: deepseek-harness\n    model: deepseek-chat\n    tools: {}\n  repo-qa-default:\n    adapter: deepseek-harness\n    model: deepseek-chat\n    tools: {}\n",
        );
    }
}

/// Strict workspace resolution for CLI commands. Never creates fallback skeleton directories.
pub fn resolve_workspace_root_strict(explicit: Option<&Path>) -> DomainResult<PathBuf> {
    if let Some(path) = explicit {
        return validate_workspace_dir(path);
    }
    if let Some(configured) = env::var_os("KNOWLEDGE_SEA_ROOT") {
        if !configured.is_empty() {
            return validate_workspace_dir(Path::new(&configured));
        }
    }
    if let Ok(cwd) = env::current_dir() {
        if let Some(found) = nearest_marked_ancestor(cwd) {
            return Ok(fs::canonicalize(&found).unwrap_or(found));
        }
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(dir) = exe.parent() {
            if let Some(found) = nearest_marked_ancestor(dir.to_path_buf()) {
                return Ok(fs::canonicalize(&found).unwrap_or(found));
            }
        }
    }
    if let Some(home) = home_dir() {
        let developer = home.join("Developer/knowledge-sea");
        if has_workspace_markers(&developer) {
            return Ok(fs::canonicalize(&developer).unwrap_or(developer));
        }
    }
    Err(DomainError::BadRequest(
        "未找到 Knowledge Sea 工作区，请通过 --workspace 或 KNOWLEDGE_SEA_ROOT 指定（需包含 content/taxonomy.yml 与 config/profiles.yml）".into(),
    ))
}

/// Resolve the markdown workspace in the same precedence order used by the desktop shell.
pub fn resolve_workspace_root() -> PathBuf {
    if let Some(configured) = env::var_os("KNOWLEDGE_SEA_ROOT") {
        let path = PathBuf::from(configured);
        if path.is_dir() {
            return path;
        }
    }

    if let Ok(cwd) = env::current_dir() {
        if let Some(found) = nearest_marked_ancestor(cwd) {
            return found;
        }
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(dir) = exe.parent() {
            if let Some(found) = nearest_marked_ancestor(dir.to_path_buf()) {
                return found;
            }
        }
    }

    if let Some(home) = home_dir() {
        let developer = home.join("Developer/knowledge-sea");
        if has_workspace_markers(&developer) {
            return developer;
        }
        let fallback = home.join("Library/Application Support/Knowledge Sea");
        ensure_fallback_skeleton(&fallback);
        return fallback;
    }

    let fallback = PathBuf::from("Knowledge Sea");
    ensure_fallback_skeleton(&fallback);
    fallback
}

/// Resolve the Vite desktop bundle, preferring development output over packaged resources.
pub fn resolve_frontend_dir(workspace_root: &Path, resource_dir: Option<&Path>) -> PathBuf {
    if let Some(configured) = env::var_os("KNOWLEDGE_SEA_FRONTEND_DIR") {
        return PathBuf::from(configured);
    }
    let dev = workspace_root.join("dist-desktop");
    if dev.join("index.html").is_file() {
        return dev;
    }
    if let Some(resource_dir) = resource_dir {
        for candidate in [
            resource_dir.join("dist-desktop"),
            resource_dir.join("_up_/dist-desktop"),
        ] {
            if candidate.join("index.html").is_file() {
                return candidate;
            }
        }
    }
    dev
}

/// Resolve the vendored Ku publish scripts in development checkouts and packaged app resources.
pub fn resolve_publish_scripts_dir(workspace_root: &Path) -> PathBuf {
    if let Some(configured) = env::var_os("KNOWLEDGE_SEA_PUBLISH_SCRIPTS") {
        let path = PathBuf::from(configured);
        if path.join("ku_bridge.py").is_file() {
            return path;
        }
    }
    let dev = workspace_root.join("scripts/publish");
    if dev.join("ku_bridge.py").is_file() {
        return dev;
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(resources) = exe.parent().and_then(|dir| dir.parent()).map(|dir| dir.join("Resources")) {
            for candidate in [
                resources.join("scripts/publish"),
                resources.join("_up_/scripts/publish"),
            ] {
                if candidate.join("ku_bridge.py").is_file() {
                    return candidate;
                }
            }
        }
    }
    dev
}
