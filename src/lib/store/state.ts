import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Article } from "../content/load";
import { getDb } from "../db";
import type { Note, NoteReply, NoteStatus, PublishTargetRecord, Topic, TopicStatus } from "./types";

type Row = Record<string, unknown>;

const now = () => new Date().toISOString();

const SECRET_KEY = /(token|secret|password|passwd|cookie|ak|sk|access.?key)/i;
const PUBLISH_SETTING_KEYS: Record<string, string> = {
  uuapUsername: "uuapUsername",
  kuRepoId: "kuRepoId",
  kuParentDocId: "kuParentDocId",
  kuBinPath: "kuBinPath",
  "baidu_ku.username": "uuapUsername",
  "baidu_ku.ku_bin_path": "kuBinPath",
  "baidu_ku.default_repo_id": "kuRepoId",
  "baidu_ku.default_parent_doc_id": "kuParentDocId",
};

function scanSecretKeys(value: unknown, path = ""): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const keyPath = path ? `${path}.${key}` : key;
    if (SECRET_KEY.test(key)) throw new Error(`发布设置不允许保存敏感字段：${keyPath}`);
    scanSecretKeys(child, keyPath);
  }
}

export function normalizePublishSettings(input: Record<string, unknown>): Record<string, string> {
  scanSecretKeys(input);
  const out: Record<string, string> = {};
  const put = (sourceKey: string, value: unknown) => {
    const key = PUBLISH_SETTING_KEYS[sourceKey];
    if (!key || value == null || value === "") return;
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      throw new Error(`发布设置字段 ${sourceKey} 必须是字符串`);
    }
    out[key] = String(value).trim();
  };
  for (const [key, value] of Object.entries(input)) {
    if (key === "baidu_ku" && value && typeof value === "object" && !Array.isArray(value)) {
      for (const [nested, nestedValue] of Object.entries(value as Record<string, unknown>)) put(`baidu_ku.${nested}`, nestedValue);
    } else {
      put(key, value);
    }
  }
  return out;
}

function publishTargetRow(row: Row): PublishTargetRecord {
  return {
    slug: String(row.slug),
    target: String(row.target),
    remoteId: String(row.remote_id),
    remoteUrl: row.remote_url == null ? null : String(row.remote_url),
    repoId: row.repo_id == null ? null : String(row.repo_id),
    parentDocId: row.parent_doc_id == null ? null : String(row.parent_doc_id),
    lastJobId: row.last_job_id == null ? null : String(row.last_job_id),
    lastPayloadHash: row.last_payload_hash == null ? null : String(row.last_payload_hash),
    lastVerifiedAt: row.last_verified_at == null ? null : String(row.last_verified_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

const jsonArray = (value: unknown): string[] => {
  if (typeof value !== "string" || !value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

function noteRow(row: Row): Note {
  return {
    id: String(row.id),
    slug: String(row.slug),
    kind: row.kind as Note["kind"],
    status: row.status as NoteStatus,
    blockId: row.block_id == null ? null : String(row.block_id),
    quoteExact: row.quote_exact == null ? null : String(row.quote_exact),
    quotePrefix: row.quote_prefix == null ? null : String(row.quote_prefix),
    quoteSuffix: row.quote_suffix == null ? null : String(row.quote_suffix),
    quoteRaw: row.quote_raw == null ? null : String(row.quote_raw),
    snippetKind: row.snippet_kind == null ? null : (String(row.snippet_kind) as Note["snippetKind"] & string),
    snippetLanguage: row.snippet_language == null ? null : String(row.snippet_language),
    blockIndex: row.block_index == null ? null : Number(row.block_index),
    anchorSection: row.anchor_section == null ? null : String(row.anchor_section),
    anchorArticleUpdatedAt: row.anchor_article_updated_at == null ? null : String(row.anchor_article_updated_at),
    body: String(row.body),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function replyRow(row: Row): NoteReply {
  return {
    id: String(row.id),
    noteId: String(row.note_id),
    author: row.author as NoteReply["author"],
    body: String(row.body),
    sourcesJson: row.sources_json == null ? null : String(row.sources_json),
    jobId: row.job_id == null ? null : String(row.job_id),
    createdAt: String(row.created_at),
  };
}

function topicRow(row: Row): Topic {
  return {
    id: String(row.id),
    title: String(row.title),
    prompt: String(row.prompt),
    repos: jsonArray(row.repos_json),
    profileId: String(row.profile_id),
    status: row.status as TopicStatus,
    suggestedTopics: jsonArray(row.suggested_topics_json),
    suggestedTags: jsonArray(row.suggested_tags_json),
    resultSlug: row.result_slug == null ? null : String(row.result_slug),
    latestJobId: row.latest_job_id == null ? null : String(row.latest_job_id),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function normalizeForFts(text: string): string {
  return text
    .replace(/([\u2e80-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af])/g, " $1 ")
    .replace(/\s+/g, " ")
    .trim();
}

export function ftsMatchQuery(text: string): string | null {
  // 按用户原始空格分词；CJK 词在索引中已被拆成带空格字符序列，因此每个词必须作为短语匹配。
  const tokens = text
    .split(/\s+/)
    .map((t) => normalizeForFts(t))
    .filter(Boolean)
    .slice(0, 16)
    .map((t) => `"${t.replaceAll('"', '""')}"`);
  return tokens.length > 0 ? tokens.join(" AND ") : null;
}

export class StateStore {
  private static readonly indexFingerprints = new WeakMap<DatabaseSync, string>();

  constructor(readonly db: DatabaseSync = getDb()) {}

  private upsertNoteFts(noteId: string): void {
    const note = this.getNote(noteId);
    this.db.prepare("DELETE FROM search_fts WHERE entity_type = 'note' AND entity_id = ?").run(noteId);
    if (!note) return;
    const replies = this.listReplies([noteId]);
    const thread = [note.body, ...replies.map((r) => r.body)].join("\n");
    this.db
      .prepare("INSERT INTO search_fts (entity_type, entity_id, title, body, tags) VALUES ('note', ?, ?, ?, '')")
      .run(note.id, normalizeForFts(`${note.slug} ${note.kind}`), normalizeForFts(thread));
  }

  collections() {
    return this.db.prepare("SELECT name, slugs FROM collection_list ORDER BY name").all()
      .map((row) => ({ name: String(row.name), slugs: jsonArray(row.slugs) }));
  }

  createCollection(name: string, slug?: string): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const created = this.db.prepare("INSERT OR IGNORE INTO collections (name) VALUES (?)").run(name).changes === 1;
      if (created && slug) this.db.prepare("INSERT INTO collection_articles (name, slug) VALUES (?, ?)").run(name, slug);
      this.db.exec("COMMIT");
      return created;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  setCollectionArticle(name: string, slug: string, included: boolean): boolean {
    if (!this.db.prepare("SELECT 1 FROM collections WHERE name = ?").get(name)) return false;
    this.db.prepare(included
      ? "INSERT OR IGNORE INTO collection_articles (name, slug) VALUES (?, ?)"
      : "DELETE FROM collection_articles WHERE name = ? AND slug = ?").run(name, slug);
    return true;
  }

  starredSlugs(): Set<string> {
    return new Set(this.db.prepare("SELECT slug FROM stars").all().map((r) => String((r as Row).slug)));
  }

  isStarred(slug: string): boolean {
    return Boolean(this.db.prepare("SELECT slug FROM stars WHERE slug = ?").get(slug));
  }

  setStarred(slug: string, starred: boolean): void {
    if (starred) {
      this.db.prepare("INSERT OR IGNORE INTO stars (slug, starred_at) VALUES (?, ?)").run(slug, now());
    } else {
      this.db.prepare("DELETE FROM stars WHERE slug = ?").run(slug);
    }
  }

  createNote(input: {
    slug: string;
    kind: Note["kind"];
    body: string;
    blockId?: string | null;
    quoteExact?: string | null;
    quotePrefix?: string | null;
    quoteSuffix?: string | null;
    quoteRaw?: string | null;
    snippetKind?: Note["snippetKind"];
    snippetLanguage?: string | null;
    blockIndex?: number | null;
    anchorSection?: string | null;
    anchorArticleUpdatedAt?: string | null;
    status?: NoteStatus;
  }): Note {
    const id = randomUUID();
    const ts = now();
    this.db
      .prepare(
        `INSERT INTO notes (id, slug, kind, status, block_id, quote_exact, quote_prefix, quote_suffix, quote_raw, snippet_kind, snippet_language, block_index, anchor_section, anchor_article_updated_at, body, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.slug,
        input.kind,
        input.status ?? "open",
        input.blockId ?? null,
        input.quoteExact ?? null,
        input.quotePrefix ?? null,
        input.quoteSuffix ?? null,
        input.quoteRaw ?? null,
        input.snippetKind ?? null,
        input.snippetLanguage ?? null,
        input.blockIndex ?? null,
        input.anchorSection ?? null,
        input.anchorArticleUpdatedAt ?? null,
        input.body,
        ts,
        ts,
      );
    this.upsertNoteFts(id);
    return this.getNote(id)!;
  }

  getNote(id: string): Note | null {
    const row = this.db.prepare("SELECT * FROM notes WHERE id = ?").get(id) as Row | undefined;
    return row ? noteRow(row) : null;
  }

  listNotes(slug?: string): Note[] {
    const rows = slug
      ? this.db.prepare("SELECT * FROM notes WHERE slug = ? ORDER BY created_at ASC").all(slug)
      : this.db.prepare("SELECT * FROM notes ORDER BY created_at ASC").all();
    return rows.map((r) => noteRow(r as Row));
  }

  updateNoteAnchor(id: string, patch: { blockId?: string | null; blockIndex?: number | null; anchorSection?: string | null; anchorArticleUpdatedAt?: string | null }): Note | null {
    const current = this.getNote(id);
    if (!current) return null;
    this.db
      .prepare("UPDATE notes SET block_id = ?, block_index = ?, anchor_section = ?, anchor_article_updated_at = ?, updated_at = ? WHERE id = ?")
      .run(
        patch.blockId === undefined ? current.blockId : patch.blockId,
        patch.blockIndex === undefined ? current.blockIndex : patch.blockIndex,
        patch.anchorSection === undefined ? current.anchorSection : patch.anchorSection,
        patch.anchorArticleUpdatedAt === undefined ? current.anchorArticleUpdatedAt : patch.anchorArticleUpdatedAt,
        now(),
        id,
      );
    return this.getNote(id);
  }

  updateNote(id: string, patch: { body?: string; status?: NoteStatus }): Note | null {
    const current = this.getNote(id);
    if (!current) return null;
    this.db
      .prepare("UPDATE notes SET body = ?, status = ?, updated_at = ? WHERE id = ?")
      .run(patch.body ?? current.body, patch.status ?? current.status, now(), id);
    if (patch.body !== undefined) this.upsertNoteFts(id);
    return this.getNote(id);
  }

  deleteNote(id: string): boolean {
    const deleted = Number(this.db.prepare("DELETE FROM notes WHERE id = ?").run(id).changes) > 0;
    if (deleted) this.db.prepare("DELETE FROM search_fts WHERE entity_type = 'note' AND entity_id = ?").run(id);
    return deleted;
  }

  addReply(input: {
    noteId: string;
    author: NoteReply["author"];
    body: string;
    sources?: unknown;
    jobId?: string | null;
  }): NoteReply {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO note_replies (id, note_id, author, body, sources_json, job_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.noteId,
        input.author,
        input.body,
        input.sources === undefined ? null : JSON.stringify(input.sources),
        input.jobId ?? null,
        now(),
      );
    const row = this.db.prepare("SELECT * FROM note_replies WHERE id = ?").get(id) as Row;
    this.upsertNoteFts(input.noteId);
    return replyRow(row);
  }

  listReplies(noteIds: string[]): NoteReply[] {
    if (noteIds.length === 0) return [];
    const marks = noteIds.map(() => "?").join(", ");
    return this.db
      .prepare(`SELECT * FROM note_replies WHERE note_id IN (${marks}) ORDER BY created_at ASC`)
      .all(...noteIds)
      .map((r) => replyRow(r as Row));
  }

  createTopic(input: {
    title: string;
    prompt: string;
    repos?: string[];
    profileId: string;
    status?: TopicStatus;
    suggestedTopics?: string[];
    suggestedTags?: string[];
  }): Topic {
    const id = randomUUID();
    const ts = now();
    this.db
      .prepare(
        `INSERT INTO topics (id, title, prompt, repos_json, profile_id, status, suggested_topics_json, suggested_tags_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.title,
        input.prompt,
        JSON.stringify(input.repos ?? []),
        input.profileId,
        input.status ?? "backlog",
        JSON.stringify(input.suggestedTopics ?? []),
        JSON.stringify(input.suggestedTags ?? []),
        ts,
        ts,
      );
    return this.getTopic(id)!;
  }

  getTopic(id: string): Topic | null {
    const row = this.db.prepare("SELECT * FROM topics WHERE id = ?").get(id) as Row | undefined;
    return row ? topicRow(row) : null;
  }

  listTopics(): Topic[] {
    return this.db
      .prepare("SELECT * FROM topics ORDER BY created_at DESC")
      .all()
      .map((r) => topicRow(r as Row));
  }

  updateTopic(
    id: string,
    patch: Partial<Pick<Topic, "title" | "prompt" | "profileId" | "status" | "resultSlug" | "latestJobId">>,
  ): Topic | null {
    const current = this.getTopic(id);
    if (!current) return null;
    this.db
      .prepare(
        `UPDATE topics SET title = ?, prompt = ?, profile_id = ?, status = ?, result_slug = ?, latest_job_id = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        patch.title ?? current.title,
        patch.prompt ?? current.prompt,
        patch.profileId ?? current.profileId,
        patch.status ?? current.status,
        patch.resultSlug === undefined ? current.resultSlug : patch.resultSlug,
        patch.latestJobId === undefined ? current.latestJobId : patch.latestJobId,
        now(),
        id,
      );
    return this.getTopic(id);
  }

  deleteTopic(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM topics WHERE id = ?").run(id).changes) > 0;
  }


  listPublishTargets(slug: string): PublishTargetRecord[] {
    return this.db
      .prepare("SELECT * FROM article_publish_targets WHERE slug = ? ORDER BY target ASC")
      .all(slug)
      .map((row) => publishTargetRow(row as Row));
  }

  getPublishTarget(slug: string, target: string): PublishTargetRecord | null {
    const row = this.db.prepare("SELECT * FROM article_publish_targets WHERE slug = ? AND target = ?").get(slug, target) as Row | undefined;
    return row ? publishTargetRow(row) : null;
  }

  upsertPublishTarget(input: {
    slug: string;
    target: string;
    remoteId: string;
    remoteUrl?: string | null;
    repoId?: string | null;
    parentDocId?: string | null;
    lastJobId?: string | null;
    lastPayloadHash?: string | null;
    lastVerifiedAt?: string | null;
  }): PublishTargetRecord {
    const existing = this.getPublishTarget(input.slug, input.target);
    const ts = now();
    this.db.prepare(
      `INSERT INTO article_publish_targets (slug, target, remote_id, remote_url, repo_id, parent_doc_id, last_job_id, last_payload_hash, last_verified_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(slug, target) DO UPDATE SET remote_id = excluded.remote_id, remote_url = excluded.remote_url,
         repo_id = excluded.repo_id, parent_doc_id = excluded.parent_doc_id, last_job_id = excluded.last_job_id,
         last_payload_hash = excluded.last_payload_hash, last_verified_at = excluded.last_verified_at, updated_at = excluded.updated_at`,
    ).run(
      input.slug,
      input.target,
      input.remoteId,
      input.remoteUrl ?? null,
      input.repoId ?? null,
      input.parentDocId ?? null,
      input.lastJobId ?? null,
      input.lastPayloadHash ?? null,
      input.lastVerifiedAt ?? null,
      existing?.createdAt ?? ts,
      ts,
    );
    return this.getPublishTarget(input.slug, input.target)!;
  }

  getPublishSettings(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const row of this.db.prepare("SELECT key, value_json FROM publish_settings ORDER BY key ASC").all() as Row[]) {
      try {
        const parsed = JSON.parse(String(row.value_json)) as unknown;
        if (typeof parsed === "string") out[String(row.key)] = parsed;
      } catch {}
    }
    return out;
  }

  setPublishSettings(settings: Record<string, unknown>): Record<string, string> {
    const normalized = normalizePublishSettings(settings);
    const ts = now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM publish_settings").run();
      for (const [key, value] of Object.entries(normalized)) {
        this.db.prepare("INSERT INTO publish_settings (key, value_json, updated_at) VALUES (?, ?, ?)").run(key, JSON.stringify(value), ts);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.getPublishSettings();
  }

  private articleFingerprint(articles: Article[]): string {
    return articles
      .map((a) => `${a.slug}:${a.updatedAt ?? a.publishedAt ?? ""}:${a.title.length}:${a.plainText.length}:${a.topics.join(",")}:${a.tags.join(",")}`)
      .join("|");
  }

  /** 仅在文章集合变化或索引为空时同步 FTS5，避免每次搜索都触发写锁。 */
  ensureSearchIndex(articles: Article[]): boolean {
    const fp = this.articleFingerprint(articles);
    if (StateStore.indexFingerprints.get(this.db) === fp) return false;
    const existing = this.db
      .prepare("SELECT entity_id FROM search_fts WHERE entity_type = 'article'")
      .all()
      .map((r) => String((r as Row).entity_id))
      .sort()
      .join("|");
    const expected = articles.map((a) => a.slug).sort().join("|");
    if (existing === expected && (articles.length > 0 || existing === "")) {
      StateStore.indexFingerprints.set(this.db, fp);
      return false;
    }
    this.syncSearchIndex(articles);
    return true;
  }

  /** shortcut: 全量重建索引；本地几十到几百篇文章足够快，规模变大后再改为哈希增量索引。 */
  syncSearchIndex(articles: Article[]): void {
    const insert = this.db.prepare(
      "INSERT INTO search_fts (entity_type, entity_id, title, body, tags) VALUES (?, ?, ?, ?, ?)",
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM search_fts").run();
      for (const article of articles) {
        insert.run(
          "article",
          article.slug,
          normalizeForFts(article.title),
          normalizeForFts(`${article.summary}\n${article.plainText}`),
          normalizeForFts([...article.topics, ...article.tags].join(" ")),
        );
      }
      const notes = this.listNotes();
      const replies = this.db
        .prepare("SELECT * FROM note_replies ORDER BY created_at ASC")
        .all()
        .map((r) => replyRow(r as Row));
      const repliesByNote = new Map<string, NoteReply[]>();
      for (const reply of replies) {
        repliesByNote.set(reply.noteId, [...(repliesByNote.get(reply.noteId) ?? []), reply]);
      }
      for (const note of notes) {
        const thread = [note.body, ...(repliesByNote.get(note.id) ?? []).map((r) => r.body)].join("\n");
        insert.run("note", note.id, normalizeForFts(`${note.slug} ${note.kind}`), normalizeForFts(thread), "");
      }
      this.db.exec("COMMIT");
      StateStore.indexFingerprints.set(this.db, this.articleFingerprint(articles));
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** 删除文章关联的本地状态；与文件移动分开，失败时可通过 .data/trash 恢复。 */
  deleteArticleData(slug: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const noteIds = this.db
        .prepare("SELECT id FROM notes WHERE slug = ?")
        .all(slug)
        .map((row) => String((row as Row).id));
      this.db.prepare("DELETE FROM collection_articles WHERE slug = ?").run(slug);
      this.db.prepare("DELETE FROM stars WHERE slug = ?").run(slug);
      if (noteIds.length > 0) {
        const marks = noteIds.map(() => "?").join(", ");
        this.db.prepare(`DELETE FROM note_replies WHERE note_id IN (${marks})`).run(...noteIds);
        this.db.prepare(`DELETE FROM search_fts WHERE entity_type = 'note' AND entity_id IN (${marks})`).run(...noteIds);
      }
      this.db.prepare("DELETE FROM notes WHERE slug = ?").run(slug);
      this.db.prepare("DELETE FROM search_fts WHERE entity_type = 'article' AND entity_id = ?").run(slug);
      this.db.prepare("UPDATE topics SET result_slug = NULL, updated_at = ? WHERE result_slug = ?").run(now(), slug);
      this.db.exec("COMMIT");
      StateStore.indexFingerprints.delete(this.db);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  ftsLookup(query: string): Array<{ entityType: string; entityId: string }> {
    const match = ftsMatchQuery(query);
    if (!match) return [];
    try {
      return this.db
        .prepare("SELECT entity_type, entity_id FROM search_fts WHERE search_fts MATCH ? LIMIT 500")
        .all(match)
        .map((row) => ({
          entityType: String((row as Row).entity_type),
          entityId: String((row as Row).entity_id),
        }));
    } catch {
      return [];
    }
  }
}
