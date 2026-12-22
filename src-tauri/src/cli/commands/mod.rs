pub mod articles;
pub mod export;
pub mod jobs;
pub mod notes;
pub mod ops;
pub mod topics;

use super::args::Cli;
use super::output::{CliError, OutputFormat};
use std::io::Read;
use std::path::Path;

pub struct CliContext<'a> {
    pub workspace: Option<&'a Path>,
    pub mode: super::client::RuntimeMode,
    pub format: OutputFormat,
}

impl<'a> CliContext<'a> {
    pub fn from_cli(cli: &'a Cli, format: OutputFormat) -> Self {
        Self {
            workspace: cli.workspace.as_deref(),
            mode: cli.mode,
            format,
        }
    }
}

pub fn read_text_source(
    inline: Option<&str>,
    file: Option<&Path>,
    from_stdin: bool,
) -> Result<Option<String>, CliError> {
    if let Some(text) = inline {
        return Ok(Some(text.to_string()));
    }
    if let Some(path) = file {
        let content = std::fs::read_to_string(path).map_err(|e| {
            CliError::usage(format!("读取文件失败 {}: {e}", path.display()))
        })?;
        return Ok(Some(content));
    }
    if from_stdin {
        let mut buf = String::new();
        std::io::stdin()
            .read_to_string(&mut buf)
            .map_err(|e| CliError::usage(format!("读取 stdin 失败：{e}")))?;
        return Ok(Some(buf));
    }
    Ok(None)
}
