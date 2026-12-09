use crate::domain::{DomainError, DomainResult};
use std::fs;
use std::path::Path;

pub(crate) fn copy_dir_recursive(src: &Path, dst: &Path) -> DomainResult<()> {
    fs::create_dir_all(dst)
        .map_err(|e| DomainError::Internal(format!("创建目录失败 {}: {e}", dst.display())))?;
    for entry in fs::read_dir(src)
        .map_err(|e| DomainError::Internal(format!("读取目录失败 {}: {e}", src.display())))?
    {
        let entry = entry.map_err(|e| DomainError::Internal(e.to_string()))?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        let file_type = entry
            .file_type()
            .map_err(|e| DomainError::Internal(e.to_string()))?;
        if file_type.is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else if file_type.is_file() {
            fs::copy(&from, &to).map_err(|e| {
                DomainError::Internal(format!("复制文件失败 {}: {e}", from.display()))
            })?;
        }
    }
    Ok(())
}

pub(crate) fn remove_dir_if_exists(path: &Path) -> DomainResult<()> {
    if path.exists() {
        fs::remove_dir_all(path)
            .map_err(|e| DomainError::Internal(format!("删除目录失败 {}: {e}", path.display())))?;
    }
    Ok(())
}

pub(crate) fn uuid8() -> String {
    uuid::Uuid::new_v4().simple().to_string()[..8].to_string()
}
