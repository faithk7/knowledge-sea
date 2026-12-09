use crate::content::load::{load_content, Content};
use crate::domain::{DomainError, DomainResult};
use crate::harness::profiles::{load_profiles, ProfilesConfig};
use crate::store::db::open_root_database;
use crate::store::{queue::QueueStore, state::StateStore};
use std::path::PathBuf;

#[derive(Clone)]
pub struct AppState {
    pub workspace_root: PathBuf,
    pub frontend_dir: PathBuf,
    pub state: StateStore,
    pub queue: QueueStore,
    pub port: u16,
}

impl AppState {
    pub fn open(workspace_root: PathBuf, frontend_dir: PathBuf, port: u16) -> DomainResult<Self> {
        let db = open_root_database(&workspace_root)?;
        Ok(Self {
            workspace_root,
            frontend_dir,
            state: StateStore::new(db.clone()),
            queue: QueueStore::new(db),
            port,
        })
    }

    pub fn load_content(&self) -> DomainResult<Content> {
        let content = load_content(&self.workspace_root);
        if content.errors.is_empty() {
            Ok(content)
        } else {
            Err(DomainError::Internal(format!(
                "内容校验失败：\n{}",
                content.errors.join("\n")
            )))
        }
    }

    pub fn sync_search_index(&self) -> DomainResult<bool> {
        let content = self.load_content()?;
        self.state.ensure_search_index(&content.articles)
    }

    pub fn profiles(&self) -> DomainResult<ProfilesConfig> {
        load_profiles(&self.workspace_root)
            .map_err(|error| DomainError::Internal(error.to_string()))
    }
}
