use crate::domain::{DomainError, DomainResult};
use std::fs::{self, File, OpenOptions};
use std::path::{Path, PathBuf};

/// RAII wrapper around an OS advisory file lock (`flock` on Unix).
pub struct FileLock {
    file: File,
    path: PathBuf,
}

impl FileLock {
    pub fn path(&self) -> &Path {
        &self.path
    }
}

#[cfg(unix)]
fn flock_op(file: &File, operation: libc::c_int) -> std::io::Result<()> {
    use std::os::unix::io::AsRawFd;
    let fd = file.as_raw_fd();
    loop {
        let rc = unsafe { libc::flock(fd, operation) };
        if rc == 0 {
            return Ok(());
        }
        let err = std::io::Error::last_os_error();
        if err.kind() == std::io::ErrorKind::Interrupted {
            continue;
        }
        return Err(err);
    }
}

#[cfg(unix)]
impl Drop for FileLock {
    fn drop(&mut self) {
        let _ = flock_op(&self.file, libc::LOCK_UN);
    }
}

fn open_lock_file(path: &Path) -> DomainResult<File> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            DomainError::Internal(format!("创建锁目录失败 {}: {e}", parent.display()))
        })?;
    }
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
        .open(path)
        .map_err(|e| DomainError::Internal(format!("打开锁文件失败 {}: {e}", path.display())))
}

pub fn content_lock_path(root: &Path) -> PathBuf {
    root.join(".data/content.lock")
}

pub fn worker_lock_path(root: &Path) -> PathBuf {
    root.join(".data/worker.lock")
}

pub fn runtime_lock_path(root: &Path) -> PathBuf {
    root.join(".data/runtime.lock")
}

pub fn acquire_exclusive_lock(path: &Path) -> DomainResult<FileLock> {
    let file = open_lock_file(path)?;
    #[cfg(unix)]
    flock_op(&file, libc::LOCK_EX).map_err(|e| {
        DomainError::Internal(format!("获取文件锁失败 {}: {e}", path.display()))
    })?;
    Ok(FileLock {
        file,
        path: path.to_path_buf(),
    })
}

pub fn try_acquire_exclusive_lock(path: &Path) -> DomainResult<Option<FileLock>> {
    let file = open_lock_file(path)?;
    #[cfg(unix)]
    match flock_op(&file, libc::LOCK_EX | libc::LOCK_NB) {
        Ok(()) => Ok(Some(FileLock {
            file,
            path: path.to_path_buf(),
        })),
        Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => Ok(None),
        Err(err) => Err(DomainError::Internal(format!(
            "尝试获取文件锁失败 {}: {err}",
            path.display()
        ))),
    }
    #[cfg(not(unix))]
    Ok(Some(FileLock {
        file,
        path: path.to_path_buf(),
    }))
}

pub fn acquire_content_lock(root: &Path) -> DomainResult<FileLock> {
    acquire_exclusive_lock(&content_lock_path(root))
}

pub fn try_acquire_worker_lock(root: &Path) -> DomainResult<Option<FileLock>> {
    try_acquire_exclusive_lock(&worker_lock_path(root))
}

/// Non-blocking probe returning `true` if another holder currently owns the lock file.
/// Does not create `.data/` or the lock file if it does not already exist.
pub fn is_lock_held(path: &Path) -> bool {
    if !path.exists() {
        return false;
    }
    let Ok(file) = OpenOptions::new().read(true).open(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        match flock_op(&file, libc::LOCK_EX | libc::LOCK_NB) {
            Ok(()) => {
                let _ = flock_op(&file, libc::LOCK_UN);
                false
            }
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => true,
            Err(_) => false,
        }
    }
    #[cfg(not(unix))]
    {
        false
    }
}
