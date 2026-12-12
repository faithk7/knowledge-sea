import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const defaultDatabasePath = join(process.cwd(), ".data", "knowledge-sea.db");
const defaultMigrationsDir = join(process.cwd(), "src", "lib", "db", "migrations");

export function migrate(db: DatabaseSync, migrationsDir = defaultMigrationsDir): void {
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  const applied = new Set(
    db
      .prepare("SELECT version FROM schema_migrations")
      .all()
      .map((row) => Number((row as { version: number }).version)),
  );
  const files = existsSync(migrationsDir)
    ? readdirSync(migrationsDir).filter((f) => /^\d+_.*\.sql$/.test(f)).sort()
    : [];

  for (const file of files) {
    const version = Number.parseInt(file.slice(0, 4), 10);
    if (applied.has(version)) continue;
    const sql = readFileSync(join(migrationsDir, file), "utf8");
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(sql);
      db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(
        version,
        new Date().toISOString(),
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw new Error(`SQLite migration ${file} failed: ${(error as Error).message}`);
    }
  }
}

export function openDatabase(path = defaultDatabasePath, migrationsDir = defaultMigrationsDir): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");
  migrate(db, migrationsDir);
  if (path === defaultDatabasePath) importResults(db, process.cwd());
  return db;
}

export function importResults(db: DatabaseSync, root: string): void {
  const dir = join(root, "content", "results");
  if (!existsSync(dir)) return;
  const sql = readFileSync(join(defaultMigrationsDir, "..", "import-result.sql"), "utf8");
  const statements = sql.split(";").filter(s => s.trim()).map(s => db.prepare(s));
  db.exec("BEGIN");
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !/^[a-z0-9-]+\.json$/.test(entry.name)) continue;
      const slug = entry.name.slice(0, -5);
      if (!existsSync(join(root, "content", "articles", slug, "index.md"))) continue;
      const data = readFileSync(join(dir, entry.name), "utf8");
      for (const statement of statements) statement.run(data, slug);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

const globalDb = globalThis as typeof globalThis & { __knowledgeSeaDb?: DatabaseSync };

export function getDb(): DatabaseSync {
  globalDb.__knowledgeSeaDb ??= openDatabase();
  return globalDb.__knowledgeSeaDb;
}
