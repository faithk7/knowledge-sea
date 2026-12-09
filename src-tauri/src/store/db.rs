use crate::domain::{DomainError, DomainResult};
use rusqlite::Connection;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

pub type SharedDb = Arc<Mutex<Connection>>;

pub const MIGRATION_0001: &str = include_str!("../../../src/lib/db/migrations/0001_init.sql");

pub fn now_iso() -> String {
    chrono::Utc::now()
        .format("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string()
}

pub fn lock_db(db: &SharedDb) -> DomainResult<MutexGuard<'_, Connection>> {
    db.lock()
        .map_err(|_| DomainError::Internal("SQLite connection lock poisoned".to_string()))
}

pub fn migrate(conn: &Connection) -> DomainResult<()> {
    conn.execute_batch("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)")?;
    let applied: bool = conn
        .query_row(
            "SELECT COUNT(*) FROM schema_migrations WHERE version = 1",
            [],
            |r| r.get::<_, i64>(0),
        )
        .map(|n| n > 0)?;
    if !applied {
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| -> DomainResult<()> {
            conn.execute_batch(MIGRATION_0001)?;
            conn.execute(
                "INSERT INTO schema_migrations (version, applied_at) VALUES (1, ?)",
                [now_iso()],
            )?;
            Ok(())
        })();
        match result {
            Ok(()) => conn.execute_batch("COMMIT")?,
            Err(error) => {
                let _ = conn.execute_batch("ROLLBACK");
                return Err(error);
            }
        }
    }
    Ok(())
}

pub fn open_database(path: impl AsRef<Path>) -> DomainResult<SharedDb> {
    let path = path.as_ref();
    if path != Path::new(":memory:") {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
    }
    let conn = Connection::open(path)?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;",
    )?;
    migrate(&conn)?;
    Ok(Arc::new(Mutex::new(conn)))
}

pub fn open_root_database(root: impl AsRef<Path>) -> DomainResult<SharedDb> {
    open_database(root.as_ref().join(".data").join("knowledge-sea.db"))
}

pub fn database_path(root: impl AsRef<Path>) -> PathBuf {
    root.as_ref().join(".data").join("knowledge-sea.db")
}
