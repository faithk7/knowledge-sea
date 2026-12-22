use crate::services::ServiceError;
use clap::ValueEnum;
use regex::Regex;
use serde::Serialize;
use serde_json::{json, Value};
use std::io::{IsTerminal, Write};
use std::sync::OnceLock;

pub const EXIT_OK: i32 = 0;
pub const EXIT_RUNTIME: i32 = 1;
pub const EXIT_USAGE: i32 = 2;
pub const EXIT_NOT_FOUND: i32 = 3;
pub const EXIT_CONFLICT: i32 = 4;
pub const EXIT_PROVIDER: i32 = 5;
pub const EXIT_TIMEOUT: i32 = 6;
pub const EXIT_INTERRUPTED: i32 = 130;

#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum OutputFormat {
    Json,
    Jsonl,
    Md,
    Text,
}

impl OutputFormat {
    pub fn is_machine(self) -> bool {
        matches!(self, Self::Json | Self::Jsonl)
    }
}

pub fn resolve_output_format(explicit: Option<OutputFormat>, json_flag: bool) -> OutputFormat {
    if json_flag {
        return OutputFormat::Json;
    }
    if let Some(format) = explicit {
        return format;
    }
    if std::io::stdout().is_terminal() {
        OutputFormat::Text
    } else {
        OutputFormat::Json
    }
}

/// Best-effort format detection from raw argv for clap parse errors.
pub fn infer_raw_output_format(args: &[String]) -> OutputFormat {
    let mut i = 1;
    let mut explicit = None;
    let mut json_flag = false;
    while i < args.len() {
        let arg = args[i].as_str();
        if arg == "--" {
            break;
        }
        if arg == "--json" {
            json_flag = true;
        } else if arg == "--format" {
            if let Some(next) = args.get(i + 1) {
                explicit = match next.as_str() {
                    "json" => Some(OutputFormat::Json),
                    "jsonl" => Some(OutputFormat::Jsonl),
                    "md" => Some(OutputFormat::Md),
                    "text" => Some(OutputFormat::Text),
                    _ => explicit,
                };
                i += 1;
            }
        } else if let Some(val) = arg.strip_prefix("--format=") {
            explicit = match val {
                "json" => Some(OutputFormat::Json),
                "jsonl" => Some(OutputFormat::Jsonl),
                "md" => Some(OutputFormat::Md),
                "text" => Some(OutputFormat::Text),
                _ => explicit,
            };
        }
        i += 1;
    }
    resolve_output_format(explicit, json_flag)
}

#[derive(Clone, Debug)]
pub struct CliError {
    pub code: &'static str,
    pub exit_code: i32,
    pub message: String,
    pub details: Option<Value>,
    pub emit_stdout: bool,
}

impl CliError {
    pub fn without_stdout_envelope(mut self) -> Self {
        self.emit_stdout = false;
        self
    }

    pub fn runtime(message: impl Into<String>) -> Self {
        Self {
            code: "runtime_error",
            exit_code: EXIT_RUNTIME,
            message: message.into(),
            details: None,
            emit_stdout: true,
        }
    }

    pub fn usage(message: impl Into<String>) -> Self {
        Self {
            code: "usage_error",
            exit_code: EXIT_USAGE,
            message: message.into(),
            details: None,
            emit_stdout: true,
        }
    }

    pub fn confirmation_required(message: impl Into<String>) -> Self {
        Self {
            code: "confirmation_required",
            exit_code: EXIT_USAGE,
            message: message.into(),
            details: None,
            emit_stdout: true,
        }
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self {
            code: "not_found",
            exit_code: EXIT_NOT_FOUND,
            message: message.into(),
            details: None,
            emit_stdout: true,
        }
    }

    pub fn conflict(message: impl Into<String>, details: Option<Value>) -> Self {
        Self {
            code: "conflict",
            exit_code: EXIT_CONFLICT,
            message: message.into(),
            details,
            emit_stdout: true,
        }
    }

    pub fn locked(message: impl Into<String>) -> Self {
        Self {
            code: "locked",
            exit_code: EXIT_CONFLICT,
            message: message.into(),
            details: None,
            emit_stdout: true,
        }
    }

    pub fn provider(message: impl Into<String>, details: Option<Value>) -> Self {
        Self {
            code: "provider_error",
            exit_code: EXIT_PROVIDER,
            message: message.into(),
            details,
            emit_stdout: true,
        }
    }

    pub fn timeout(message: impl Into<String>, details: Option<Value>) -> Self {
        Self {
            code: "timeout",
            exit_code: EXIT_TIMEOUT,
            message: message.into(),
            details,
            emit_stdout: true,
        }
    }

    pub fn interrupted(message: impl Into<String>, details: Option<Value>) -> Self {
        Self {
            code: "interrupted",
            exit_code: EXIT_INTERRUPTED,
            message: message.into(),
            details,
            emit_stdout: true,
        }
    }

    pub fn from_http(status: u16, body_text: &str) -> Self {
        let parsed: Option<Value> = serde_json::from_str(body_text).ok();
        let message = parsed
            .as_ref()
            .and_then(|v| v.get("error").and_then(Value::as_str))
            .map(str::to_string)
            .unwrap_or_else(|| {
                if body_text.trim().is_empty() {
                    format!("HTTP {status}")
                } else {
                    body_text.trim().to_string()
                }
            });
        let details = parsed.and_then(|v| match v {
            Value::Object(mut map) => {
                map.remove("error");
                if map.is_empty() {
                    None
                } else {
                    Some(Value::Object(map))
                }
            }
            _ => None,
        });
        match status {
            400 | 422 => Self {
                code: "validation_error",
                exit_code: EXIT_USAGE,
                message,
                details,
                emit_stdout: true,
            },
            401 | 403 => {
                if is_provider_error_text(&message) {
                    Self::provider(message, details)
                } else {
                    Self {
                        code: "forbidden",
                        exit_code: EXIT_RUNTIME,
                        message,
                        details,
                        emit_stdout: true,
                    }
                }
            }
            404 => Self {
                code: "not_found",
                exit_code: EXIT_NOT_FOUND,
                message,
                details,
                emit_stdout: true,
            },
            409 | 423 => Self::conflict(message, details),
            429 => Self::provider(message, details),
            502 | 503 => {
                if is_provider_error_text(&message) {
                    Self::provider(message, details)
                } else {
                    Self {
                        code: "runtime_error",
                        exit_code: EXIT_RUNTIME,
                        message,
                        details,
                        emit_stdout: true,
                    }
                }
            }
            _ => {
                if is_provider_error_text(&message) {
                    Self::provider(message, details)
                } else {
                    Self {
                        code: "runtime_error",
                        exit_code: EXIT_RUNTIME,
                        message,
                        details,
                        emit_stdout: true,
                    }
                }
            }
        }
    }

    pub fn to_json_envelope(&self) -> Value {
        json!({
            "ok": false,
            "error": {
                "code": self.code,
                "exitCode": self.exit_code,
                "message": self.message,
                "details": self.details.clone().unwrap_or(Value::Null),
            }
        })
    }
}

impl From<ServiceError> for CliError {
    fn from(value: ServiceError) -> Self {
        let exit_code = match value.status {
            400 | 422 => EXIT_USAGE,
            404 => EXIT_NOT_FOUND,
            409 | 423 => EXIT_CONFLICT,
            429 => EXIT_PROVIDER,
            _ if is_provider_error_text(&value.message) => EXIT_PROVIDER,
            _ => EXIT_RUNTIME,
        };
        let code = if exit_code == EXIT_PROVIDER {
            "provider_error"
        } else {
            value.code
        };
        Self {
            code,
            exit_code,
            message: value.message,
            details: value.details,
            emit_stdout: true,
        }
    }
}

impl From<crate::domain::DomainError> for CliError {
    fn from(value: crate::domain::DomainError) -> Self {
        Self::from(ServiceError::from(value))
    }
}

impl From<std::io::Error> for CliError {
    fn from(value: std::io::Error) -> Self {
        Self::runtime(value.to_string())
    }
}

impl From<serde_json::Error> for CliError {
    fn from(value: serde_json::Error) -> Self {
        Self::runtime(value.to_string())
    }
}

pub fn is_provider_error_text(text: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(
            r"(?i)(?:insufficient[_ -](?:user[_ -])?(?:quota|balance)|quota[_-](?:exceeded|exhausted)|billing_hard_limit_reached|exceeded your current quota|余额不足|额度已耗尽|额度已用尽|用户额度不足|rate[_ -]?limit|too many requests|请求过于频繁|请求频率超限|触发限流|模型服务限流|\b429\b|\b401\b|\b403\b|invalid[_ -]?api[_ -]?key|unauthorized|authentication|缺少\s+[A-Z0-9_]*API_KEY|API\s*key|DEEPSEEK_HARNESS_COMMAND|dsh\s+.*(?:未找到|不可用|失败|登录|auth))",
        )
        .expect("provider error regex")
    });
    re.is_match(text)
}

pub fn classify_job_failure_exit_code(error: Option<&str>) -> i32 {
    if error.is_some_and(is_provider_error_text) {
        EXIT_PROVIDER
    } else {
        EXIT_RUNTIME
    }
}

pub fn write_stdout_line(line: &str) {
    let mut stdout = std::io::stdout().lock();
    let _ = stdout.write_all(line.as_bytes());
    let _ = stdout.write_all(b"\n");
    let _ = stdout.flush();
}

pub fn emit_json<T: Serialize>(value: &T, format: OutputFormat) -> Result<(), CliError> {
    let line = if format == OutputFormat::Jsonl {
        serde_json::to_string(value)?
    } else {
        serde_json::to_string_pretty(value)?
    };
    write_stdout_line(&line);
    Ok(())
}

pub fn emit_stream_event(event: &Value) {
    if let Ok(line) = serde_json::to_string(event) {
        write_stdout_line(&line);
    }
}

pub fn emit_error(error: &CliError, format: OutputFormat) {
    if format.is_machine() && error.emit_stdout {
        if let Ok(line) = serde_json::to_string(&error.to_json_envelope()) {
            write_stdout_line(&line);
        }
    }
    eprintln!("error[{}]: {}", error.code, error.message);
}

pub fn emit_result(
    value: Value,
    format: OutputFormat,
    render_text: impl FnOnce(&Value) -> String,
    render_md: impl FnOnce(&Value) -> String,
) -> Result<(), CliError> {
    match format {
        OutputFormat::Json => {
            write_stdout_line(&serde_json::to_string_pretty(&value)?);
        }
        OutputFormat::Jsonl => {
            write_stdout_line(&serde_json::to_string(&value)?);
        }
        OutputFormat::Text => {
            write_stdout_line(&render_text(&value));
        }
        OutputFormat::Md => {
            write_stdout_line(&render_md(&value));
        }
    }
    Ok(())
}

pub fn emit_raw_string(text: &str) {
    let mut stdout = std::io::stdout().lock();
    let _ = stdout.write_all(text.as_bytes());
    if !text.ends_with('\n') {
        let _ = stdout.write_all(b"\n");
    }
    let _ = stdout.flush();
}
