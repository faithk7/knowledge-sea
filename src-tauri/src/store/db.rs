use crate::domain::{DomainError, DomainResult};
use rusqlite::Connection;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

pub type SharedDb = Arc<Mutex<Connection>>;

pub const MIGRATION_0001: &str = include_str!("../../../src/lib/db/migrations/0001_init.sql");
const MIGRATION_0002: &str =
    include_str!("../../../src/lib/db/migrations/0002_delete_job_history.sql");

const MIGRATION_0003: &str = include_str!("../../../src/lib/db/migrations/0003_article_drafts.sql");
const MIGRATION_0004: &str =
    include_str!("../../../src/lib/db/migrations/0004_note_anchor_metadata.sql");
const MIGRATION_0005: &str =
    include_str!("../../../src/lib/db/migrations/0005_publish_targets.sql");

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
    for (version, sql) in [
        (1, MIGRATION_0001),
        (2, MIGRATION_0002),
        (3, MIGRATION_0003),
        (4, MIGRATION_0004),
        (5, MIGRATION_0005),
        (
            6,
            include_str!("../../../src/lib/db/migrations/0006_rate_limits.sql"),
        ),
        (
            7,
            include_str!("../../../src/lib/db/migrations/0007_attempt_clocks.sql"),
        ),
        (
            8,
            include_str!("../../../src/lib/db/migrations/0008_collections.sql"),
        ),
    ] {
        if conn
            .prepare("SELECT 1 FROM schema_migrations WHERE version = ?")?
            .exists([version])?
        {
            continue;
        }
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| -> DomainResult<()> {
            conn.execute_batch(sql)?;
            conn.execute(
                "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
                rusqlite::params![version, now_iso()],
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
    let root = root.as_ref();
    let db = open_database(database_path(root))?;
    import_results(&db, root)?;
    Ok(db)
}

pub fn import_results(db: &SharedDb, root: &Path) -> DomainResult<()> {
    let dir = root.join("content/results");
    if dir.is_dir() {
        let mut conn = lock_db(db)?;
        let tx = conn.transaction()?;
        let sql = include_str!("../../../src/lib/db/import-result.sql");
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(slug) = name.to_str().and_then(|name| name.strip_suffix(".json")) else {
                continue;
            };
            if !entry.file_type()?.is_file()
                || !slug
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
                || !root
                    .join("content/articles")
                    .join(slug)
                    .join("index.md")
                    .is_file()
            {
                continue;
            }
            let data = fs::read_to_string(entry.path())?;
            for statement in sql.split(';').filter(|s| !s.trim().is_empty()) {
                tx.prepare_cached(statement)?
                    .execute([data.as_str(), slug])?;
            }
        }
        tx.commit()?;
    }
    Ok(())
}

pub fn database_path(root: impl AsRef<Path>) -> PathBuf {
    root.as_ref().join(".data").join("knowledge-sea.db")
}
