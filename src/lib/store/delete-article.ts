import { randomUUID } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { withContentPublishLock } from "./publish";
import { QueueStore } from "./queue";
import { StateStore } from "./state";

const SLUG_FORMAT = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
type Row = Record<string, unknown>;

export class DeleteArticleError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function reject(status: number, message: string): never {
  throw new DeleteArticleError(status, message);
}

function assertSafeArticleTree(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) reject(400, "文章目录包含符号链接，已拒绝删除");
    if (stat.isDirectory()) assertSafeArticleTree(path);
    else if (!stat.isFile()) reject(400, "文章目录包含非常规文件，已拒绝删除");
  }
}

function payloadObject(json: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(json) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function activeJobTargetsSlug(queue: QueueStore, slug: string): boolean {
  const jobs = queue.db
    .prepare("SELECT type, payload_json FROM jobs WHERE status IN ('queued', 'running')")
    .all() as Row[];
  for (const job of jobs) {
    const payload = payloadObject(String(job.payload_json));
    if (!payload) continue;
    for (const key of ["slug", "articleSlug", "resultSlug"]) {
      if (payload[key] === slug) return true;
    }
    if (job.type === "answer_question" && typeof payload.noteId === "string") {
      const note = queue.db.prepare("SELECT id FROM notes WHERE id = ? AND slug = ?").get(payload.noteId, slug);
      if (note) return true;
    }
    if (job.type === "generate_article" && typeof payload.topicId === "string") {
      const topic = queue.db.prepare("SELECT result_slug FROM topics WHERE id = ?").get(payload.topicId) as Row | undefined;
      if (topic?.result_slug === slug) return true;
    }
  }
  return false;
}

function moveDirectory(source: string, target: string): void {
  try {
    renameSync(source, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    cpSync(source, target, { recursive: true, dereference: false });
    rmSync(source, { recursive: true, force: true });
  }
}

export async function deleteArticleBySlug(
  slug: string,
  options: { root?: string; state?: StateStore; queue?: QueueStore } = {},
): Promise<{ slug: string; trashPath: string }> {
  if (!SLUG_FORMAT.test(slug)) reject(400, "文章 slug 无效");
  const root = options.root ?? process.cwd();
  const state = options.state ?? new StateStore();
  const queue = options.queue ?? new QueueStore(state.db);

  return withContentPublishLock(async () => {
    const articlesRoot = resolve(root, "content", "articles");
    const target = resolve(articlesRoot, slug);
    if (!target.startsWith(articlesRoot + sep)) reject(400, "文章路径不安全");
    if (!existsSync(target)) reject(404, "文章不存在");
    const stat = lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isDirectory()) reject(400, "文章路径不安全");
    assertSafeArticleTree(target);
    if (activeJobTargetsSlug(queue, slug)) reject(409, "该文章有正在执行的任务，请先取消后再删除");

    const trashRoot = join(root, ".data", "trash");
    mkdirSync(trashRoot, { recursive: true });
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const trashPath = join(trashRoot, `${slug}-${timestamp}-${randomUUID().slice(0, 8)}`);
    moveDirectory(target, trashPath);
    try {
      state.deleteArticleData(slug);
    } catch (error) {
      try {
        moveDirectory(trashPath, target);
      } catch (restoreError) {
        throw new Error(`${(error as Error).message}；且移回文章失败：${(restoreError as Error).message}`);
      }
      throw error;
    }
    return { slug, trashPath };
  });
}
