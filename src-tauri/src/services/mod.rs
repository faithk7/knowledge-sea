pub mod articles;
pub mod export;
pub mod jobs;
pub mod lock;
pub mod notes;
pub mod runtime;
pub mod topics;

use crate::domain::DomainError;
use rusqlite::Connection;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

#[derive(Debug, Clone)]
pub struct ServiceError {
    pub status: u16,
    pub code: &'static str,
    pub message: String,
    pub details: Option<Value>,
}

impl ServiceError {
    pub fn bad(message: impl Into<String>) -> Self {
        Self {
            status: 400,
            code: "validation_error",
            message: message.into(),
            details: None,
        }
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self {
            status: 404,
            code: "not_found",
            message: message.into(),
            details: None,
        }
    }

    pub fn conflict(message: impl Into<String>) -> Self {
        Self {
            status: 409,
            code: "conflict",
            message: message.into(),
            details: None,
        }
    }

    pub fn conflict_with_details(message: impl Into<String>, details: Value) -> Self {
        Self {
            status: 409,
            code: "conflict",
            message: message.into(),
            details: Some(details),
        }
    }

    pub fn forbidden(message: impl Into<String>) -> Self {
        Self {
            status: 403,
            code: "forbidden",
            message: message.into(),
            details: None,
        }
    }

    pub fn internal(error: impl std::fmt::Display) -> Self {
        Self {
            status: 500,
            code: "internal_error",
            message: error.to_string(),
            details: None,
        }
    }

    pub fn to_http_json(&self) -> Value {
        let mut obj = Map::new();
        obj.insert("error".into(), Value::String(self.message.clone()));
        if let Some(Value::Object(extra)) = &self.details {
            for (k, v) in extra {
                obj.insert(k.clone(), v.clone());
            }
        }
        Value::Object(obj)
    }
}

impl std::fmt::Display for ServiceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ServiceError {}

impl From<DomainError> for ServiceError {
    fn from(value: DomainError) -> Self {
        let status = value.status();
        let message = value.to_string();
        match value {
            DomainError::NotFound(_) => Self::not_found(message),
            DomainError::BadRequest(_) => Self::bad(message),
            DomainError::Conflict(_) => Self::conflict(message),
            DomainError::Forbidden(_) => Self::forbidden(message),
            DomainError::Internal(_) => Self {
                status,
                code: "internal_error",
                message,
                details: None,
            },
        }
    }
}

impl From<rusqlite::Error> for ServiceError {
    fn from(value: rusqlite::Error) -> Self {
        Self::internal(value)
    }
}

impl From<serde_json::Error> for ServiceError {
    fn from(value: serde_json::Error) -> Self {
        Self::internal(value)
    }
}

impl From<std::io::Error> for ServiceError {
    fn from(value: std::io::Error) -> Self {
        Self::internal(value)
    }
}

pub type ServiceResult<T> = Result<T, ServiceError>;

pub fn sha256_hex(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub fn validate_text(value: &str, max_chars: usize, field: &str) -> ServiceResult<String> {
    let trimmed = value.trim();
    let len = trimmed.chars().count();
    if len == 0 {
        return Err(ServiceError::bad(format!("{field} 不能为空")));
    }
    if len > max_chars {
        return Err(ServiceError::bad(format!(
            "{field} 长度不能超过 {max_chars}"
        )));
    }
    Ok(trimmed.to_string())
}

pub fn validate_body_text(value: &str) -> ServiceResult<String> {
    validate_text(value, 10_000, "body")
}

pub fn in_transaction<T>(
    conn: &Connection,
    operation: impl FnOnce(&Connection) -> ServiceResult<T>,
) -> ServiceResult<T> {
    conn.execute_batch("BEGIN IMMEDIATE")?;
    match operation(conn) {
        Ok(value) => {
            conn.execute_batch("COMMIT")?;
            Ok(value)
        }
        Err(error) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(error)
        }
    }
}
