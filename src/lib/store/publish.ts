import { randomUUID } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, copyFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { hasFrontmatterLikeBlockAtStart } from "../content/frontmatter";
import { renderMarkdown, type Asset } from "../content/markdown";
import { formatIssues, frontMatterSchema, taxonomySchema } from "../content/schema";
import { type ArticleRepair, loadContent } from "../content/load";

const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$/;

let contentPublishLock: Promise<void> = Promise.resolve();

export function isNonfatalStaleCrossArticleLinkError(error: string): boolean {
  return (error.includes("链接的文章 ") && error.includes(" 不存在或未发布")) ||
    (error.includes("related 中的文章「") && error.includes("」不存在"));
}

export function fatalContentErrors(errors: string[]): string[] {
  return errors.filter((error) => !isNonfatalStaleCrossArticleLinkError(error));
}

export function withContentPublishLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = contentPublishLock.then(fn);
  contentPublishLock = run.then(() => undefined, () => undefined);
  return run;
}

export function loadForJob(log: (level: "info", message: string) => void, root = process.cwd()) {
  return withContentPublishLock(async () => {
    const repairs: ArticleRepair[] = [];
    const content = await loadContent(root, repairs);
    const errors = fatalContentErrors(content.errors);
    if (errors.length) {
      throw Object.assign(new Error(`现有内容库校验失败：${errors.join("；")}`), { retryable: false });
    }
    for (const { file, slug, original, replacement } of repairs) {
      const id = randomUUID();
      const dir = join(root, ".data", "revisions", slug);
      const backup = join(dir, `repair-${id}.md`);
      const temp = `${file}.${id}.tmp`;
      mkdirSync(dir, { recursive: true });
      writeFileSync(backup, original, { flag: "wx", mode: 0o600, flush: true });
      try {
        writeFileSync(temp, replacement, { flag: "wx", mode: lstatSync(file).mode, flush: true });
        if (!lstatSync(file).isFile() || readFileSync(file, "utf8") !== original) {
          throw new Error(`修复期间文件已变更：${file}`);
        }
        renameSync(temp, file);
      } finally {
        rmSync(temp, { force: true });
      }
      log("info", `已修复 ${slug} 的重复 frontmatter，原文备份：${backup}`);
    }
    return content;
  });
}

function badRequest(message: string): Error {
  return Object.assign(new Error(message), { retryable: false });
}

function assertNoSymlinks(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (lstatSync(path).isSymbolicLink()) throw badRequest(`暂存产物含符号链接：${path}`);
    if (entry.isDirectory()) assertNoSymlinks(path);
    else if (!entry.isFile()) throw badRequest(`暂存产物含非常规文件：${path}`);
  }
}


const IMAGE_FILE = /\.(png|jpe?g|gif|webp|svg)$/i;

function assertStagingLayout(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "index.md" && entry.isFile()) continue;
    if (entry.name === "assets" && entry.isDirectory()) continue;
    throw badRequest(`暂存产物只允许 index.md 与 assets/：${entry.name}`);
  }
  const assetsDir = join(dir, "assets");
  if (!existsSync(assetsDir)) return;
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (!entry.isFile() || !IMAGE_FILE.test(entry.name)) throw badRequest(`assets/ 只允许图片文件：${path}`);
    }
  };
  walk(assetsDir);
}

/** 校验暂存 Markdown 后原子移入 content/articles；失败时正式文章库不变。 */
export async function publishStagedArticle(
  stagingDir: string,
  root = process.cwd(),
  options: { overwriteSlug?: string; revisionId?: string } = {},
): Promise<{ slug: string; title: string; assets: Asset[]; backupPath?: string }> {
  const indexFile = join(stagingDir, "index.md");
  if (!existsSync(indexFile)) throw badRequest("暂存目录缺少 index.md");
  assertNoSymlinks(stagingDir);
  assertStagingLayout(stagingDir);
  const rawFile = readFileSync(indexFile, "utf8").replace(/^﻿/, "");
  const match = FRONT_MATTER.exec(rawFile);
  if (!match) throw badRequest("生成结果缺少 --- 包围的 frontmatter");
  let raw: unknown;
  try {
    raw = parseYaml(match[1]!);
  } catch (error) {
    throw badRequest(`frontmatter YAML 无效：${(error as Error).message}`);
  }
  const parsed = frontMatterSchema.safeParse(raw);
  if (!parsed.success) throw badRequest(`frontmatter 校验失败：${formatIssues(parsed.error).join("；")}`);
  const fm = parsed.data;
  if (fm.status !== "published" || fm.access !== "free" || !fm.published_at) {
    throw badRequest("生成文章必须是 status: published、access: free 且含 published_at");
  }

  const overwrite = options.overwriteSlug !== undefined;
  if (overwrite && fm.slug !== options.overwriteSlug) {
    throw badRequest(`暂存文章 slug「${fm.slug}」与改写目标「${options.overwriteSlug}」不一致`);
  }

  const content = await loadContent(root);
  const fatalErrors = fatalContentErrors(content.errors);
  if (fatalErrors.length > 0) throw badRequest(`现有内容库校验失败，拒绝发布：${fatalErrors.join("；")}`);
  const targetExists = content.articles.some((a) => a.slug === fm.slug) || existsSync(join(root, "content", "articles", fm.slug));
  if (overwrite) {
    if (!targetExists) throw badRequest(`改写目标「${fm.slug}」不存在`);
  } else if (targetExists) {
    throw badRequest(`slug「${fm.slug}」已存在`);
  }
  const topics = new Set(content.taxonomy.topics.map((t) => t.id));
  const tags = new Set(content.taxonomy.tags.map((t) => t.id));
  for (const topic of fm.topics) if (!topics.has(topic)) throw badRequest(`主题「${topic}」不在 taxonomy.yml 中`);
  for (const tag of fm.tags) if (!tags.has(tag)) throw badRequest(`标签「${tag}」不在 taxonomy.yml 中`);

  const body = match[2] ?? "";
  if (hasFrontmatterLikeBlockAtStart(body)) {
    throw badRequest("正文开头疑似残留 YAML frontmatter，拒绝发布");
  }

  const errors: string[] = [];
  const assets: Asset[] = [];
  await renderMarkdown(body, {
    articleDir: stagingDir,
    lineOffset: match[1]!.split("\n").length + 2,
    articleSlugs: new Set([...content.articles.map((a) => a.slug), ...Object.keys(content.redirects)]),
    errors,
    assets,
    mechanismDiagrams: fm.source?.origin === "generated" ? { requireSection: fm.source.repos.length > 0 } : undefined,
  });
  if (errors.length > 0) throw badRequest(`Markdown 校验失败：${errors.join("；")}`);

  const articlesDir = join(root, "content", "articles");
  const tempTarget = join(articlesDir, `.publish-${fm.slug}-${randomUUID()}`);
  const finalTarget = join(articlesDir, fm.slug);
  mkdirSync(articlesDir, { recursive: true });
  let backupPath: string | undefined;
  if (overwrite) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const revision = options.revisionId ? `${stamp}-${options.revisionId.replace(/[^a-zA-Z0-9_-]/g, "")}` : stamp;
    backupPath = join(root, ".data", "revisions", fm.slug, `${revision}.md`);
    mkdirSync(join(root, ".data", "revisions", fm.slug), { recursive: true });
    copyFileSync(join(finalTarget, "index.md"), backupPath);
  }
  // 先复制内容寻址媒体；同名文件内容相同可安全覆盖。rename 仍是最后的发布动作。
  const mediaDir = join(root, "public", "media");
  mkdirSync(mediaDir, { recursive: true });
  for (const asset of assets) copyFileSync(asset.src, join(mediaDir, asset.name));
  try {
    cpSync(stagingDir, tempTarget, { recursive: true });
  } catch (error) {
    rmSync(tempTarget, { recursive: true, force: true });
    throw error;
  }
  if (!overwrite) {
    try {
      renameSync(tempTarget, finalTarget);
    } catch (error) {
      rmSync(tempTarget, { recursive: true, force: true });
      throw error;
    }
  } else {
    const swapBackup = join(articlesDir, `.rewrite-backup-${fm.slug}-${randomUUID()}`);
    try {
      renameSync(finalTarget, swapBackup);
      try {
        renameSync(tempTarget, finalTarget);
      } catch (error) {
        renameSync(swapBackup, finalTarget);
        throw error;
      }
      rmSync(swapBackup, { recursive: true, force: true });
    } catch (error) {
      rmSync(tempTarget, { recursive: true, force: true });
      throw error;
    }
  }
  rmSync(stagingDir, { recursive: true, force: true });
  return { slug: fm.slug, title: fm.title, assets, backupPath };
}

export function taxonomySummary(root = process.cwd()) {
  const text = readFileSync(join(root, "content", "taxonomy.yml"), "utf8");
  return taxonomySchema.parse(parseYaml(text));
}
