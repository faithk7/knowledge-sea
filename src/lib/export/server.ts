import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { loadContent } from "../content/load";
import { mermaidTitle } from "../content/mermaid";
import type { ExportDocument, ExportNote, KuPreflightResult, PublishTargetRecord, WeChatMermaidBlock } from "./types";
import { composeNotesMarkdown } from "./notes-markdown";
import type { StateStore } from "../store/state";

export type KuPublishPayload = {
  slug: string;
  mode: "update" | "create";
  docId?: string;
  title?: string;
  repoId?: string;
  parentDocId?: string;
  username: string;
  notes?: ExportNote[];
  noteIds?: string[];
  includeNotes?: boolean;
  includeReplies?: boolean;
  confirmDiagramOverwrite?: boolean;
  reuseExistingImages?: boolean;
  kuBinPath?: string;
};

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

function cleanUrl(raw: string): string {
  let decoded = raw;
  try { decoded = decodeURIComponent(raw); } catch {}
  return (decoded.split(/[?#]/)[0] ?? decoded).replace(/^\.\//, "");
}

function resolveImageAsset(articleDir: string, rawUrl: string): { key: string; file: string; mime: string } | null {
  if (/^(https?:|data:|mailto:)/i.test(rawUrl)) return null;
  const rel = cleanUrl(rawUrl);
  if (!rel || rel.includes("\\") || rel.includes("\0")) throw new Error("资源路径含非法字符");
  const lexicalRoot = resolve(articleDir, "assets");
  const lexicalFile = resolve(articleDir, rel);
  if (lexicalFile !== lexicalRoot && !lexicalFile.startsWith(lexicalRoot + sep)) throw new Error("资源必须位于本文章的 assets/ 目录内");
  const assetsRoot = realpathSync(lexicalRoot);
  const file = realpathSync(lexicalFile);
  if (file !== assetsRoot && !file.startsWith(assetsRoot + sep)) throw new Error("资源必须位于本文章的 assets/ 目录内");
  if (!statSync(file).isFile()) throw new Error("资源路径不能是目录");
  const ext = extname(file).toLowerCase();
  const mime = IMAGE_MIME[ext];
  if (!mime) throw new Error("资源必须是 PNG/JPEG/GIF/WebP/SVG 图片");
  if (ext === ".svg") {
    const content = readFileSync(file, "utf8");
    if (/<script\b|on[a-z]+\s*=|javascript:/i.test(content)) throw new Error("SVG 资源包含不安全的脚本内容");
  }
  return { key: rel, file, mime };
}

export async function prepareWechatDocument(slug: string, root = process.cwd()): Promise<{ document: ExportDocument; mermaidBlocks: WeChatMermaidBlock[] }> {
  const content = await loadContent(root);
  const article = content.articles.find((item) => item.slug === slug);
  if (!article) throw new Error("文章不存在");
  const articleDir = join(root, "content", "articles", slug);
  const assets: Record<string, string> = {};
  for (const match of article.markdown.matchAll(/!\[[^\]]*\]\((<[^>]+>|[^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const raw = (match[1] ?? "").replace(/^<|>$/g, "");
    const asset = resolveImageAsset(articleDir, raw);
    if (!asset) continue;
    assets[asset.key] = `data:${asset.mime};base64,${readFileSync(asset.file).toString("base64")}`;
  }
  const mermaidBlocks: WeChatMermaidBlock[] = [];
  for (const match of article.markdown.matchAll(/```mermaid\s*\n([\s\S]*?)```/g)) {
    mermaidBlocks.push({ index: mermaidBlocks.length, source: match[1] ?? "", title: mermaidTitle(match[1] ?? "") });
  }
  return {
    document: { slug: article.slug, title: article.title, markdown: article.markdown, assets },
    mermaidBlocks,
  };
}

function commandExists(command: string, args: string[] = ["--version"]): Promise<boolean> {
  return new Promise<boolean>((resolvePromise) => {
    const child = spawn(command, args, { stdio: "ignore" });
    child.on("error", () => resolvePromise(false));
    child.on("close", (code) => resolvePromise(code === 0));
  });
}

export function resolveKuBin(settings: Record<string, string> = {}, explicit?: string): string {
  return explicit || process.env.KU_BIN_PATH || process.env.KU_BIN || settings.kuBinPath || join(process.env.HOME ?? "", ".agents/skills/ku-doc-manage/bin/ku");
}

export async function kuCapabilities(settings: Record<string, string> = {}, explicitKuBin?: string) {
  const kuBin = resolveKuBin(settings, explicitKuBin);
  const kuCli = Boolean(kuBin && existsSync(kuBin));
  return {
    python3: await commandExists("python3"),
    kuCli,
    kuBin,
    authEnv: Boolean(process.env.SANDBOX_USERNAME || process.env.BAIDU_CC_USERNAME || existsSync(join(process.env.HOME ?? "", ".ugate"))),
  };
}

function jsonObject(stdout: string): unknown {
  const start = stdout.indexOf("{");
  if (start < 0) return null;
  try { return JSON.parse(stdout.slice(start)); } catch { return null; }
}

function countDiagrams(value: unknown): number {
  if (!value || typeof value !== "object") return 0;
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + countDiagrams(item), 0);
  const obj = value as Record<string, unknown>;
  return (obj.type === "diagram" ? 1 : 0) + Object.values(obj).reduce<number>((sum, item) => sum + countDiagrams(item), 0);
}

async function runJson(command: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string; code: number }> {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => resolvePromise({ ok: false, stdout, stderr: String(error), code: 1 }));
    child.on("close", (code) => resolvePromise({ ok: code === 0, stdout, stderr, code: code ?? 1 }));
  });
}

export function payloadNotes(state: StateStore | null, payload: KuPublishPayload): ExportNote[] {
  if (Array.isArray(payload.notes)) return payload.notes;
  if (!state || payload.includeNotes === false) return [];
  const wanted = Array.isArray(payload.noteIds) && payload.noteIds.length > 0 ? new Set(payload.noteIds) : null;
  const notes = state.listNotes(payload.slug).filter((note) => !wanted || wanted.has(note.id));
  const replies = state.listReplies(notes.map((note) => note.id));
  return notes.map((note) => ({
    ...note,
    replies: payload.includeReplies === false ? [] : replies.filter((reply) => reply.noteId === note.id),
  }));
}

export async function publishMarkdown(root: string, state: StateStore | null, payload: KuPublishPayload): Promise<{ markdown: string; articleDir: string; articleTitle: string }> {
  const content = await loadContent(root);
  const article = content.articles.find((item) => item.slug === payload.slug);
  if (!article) throw new Error("文章不存在");
  const notes = payloadNotes(state, payload);
  const markdown = composeNotesMarkdown(article.markdown, notes, { includeReplies: payload.includeReplies !== false, includeSources: true });
  return { markdown, articleDir: join(root, "content", "articles", payload.slug), articleTitle: article.title };
}

function copyAssets(sourceDir: string, targetDir: string) {
  const source = join(sourceDir, "assets");
  if (existsSync(source)) cpSync(source, join(targetDir, "assets"), { recursive: true });
}


function findings(value: unknown): Array<{ line?: number; message: string; excerpt?: string }> {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    if (Array.isArray(item)) {
      const [line, excerpt] = item;
      return { line: typeof line === "number" ? line : undefined, message: String(excerpt ?? item.join(" ")), excerpt: typeof excerpt === "string" ? excerpt : undefined };
    }
    if (item && typeof item === "object") return item as { line?: number; message: string; excerpt?: string };
    return { message: String(item) };
  });
}

function readMeta(path: string): Record<string, unknown> {
  try { return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>; } catch { return {}; }
}

export async function runKuPreflight(root: string, state: StateStore | null, payload: KuPublishPayload): Promise<KuPreflightResult> {
  const settings = state?.getPublishSettings() ?? {};
  const capabilities = await kuCapabilities(settings, payload.kuBinPath);
  const warnings: string[] = [];
  let diagramCount = 0;
  if (payload.mode === "update" && payload.docId && capabilities.kuCli) {
    const queried = await runJson("bash", [capabilities.kuBin, "query-content", "--doc-id", payload.docId, "--protocol", "json"]);
    if (queried.ok) {
      diagramCount = countDiagrams(jsonObject(queried.stdout));
    } else {
      warnings.push("无法读取远端文档，已跳过流程图安全检查");
    }
  } else if (payload.mode === "update" && !capabilities.kuCli) {
    warnings.push("未找到 ku CLI，本次仅执行离线格式审计");
  }

  const staging = mkdtempSync(join(tmpdir(), "ks-ku-preflight-"));
  try {
    const { markdown, articleDir } = await publishMarkdown(root, state, payload);
    copyAssets(articleDir, staging);
    const input = join(staging, "input.md");
    const output = join(staging, "output.md");
    const metaPath = join(staging, "meta.json");
    writeFileSync(input, markdown, "utf8");
    const args = [
      join(root, "scripts/publish/md_to_ku.py"),
      "--input", input,
      "--doc-id", payload.docId || "draft",
      "--output", output,
      "--meta", metaPath,
      "--offline",
      "--dry",
      "--ku-bin", capabilities.kuBin,
    ];
    const converted = capabilities.python3 ? await runJson("python3", args) : { ok: false, stdout: "", stderr: "python3 not found", code: 1 };
    const meta = readMeta(metaPath);
    const hardBlock = diagramCount > 0 && payload.confirmDiagramOverwrite !== true;
    return {
      ok: true,
      canPublish: capabilities.python3 && capabilities.kuCli && converted.ok && !hardBlock,
      capabilities: { python3: capabilities.python3, kuCli: capabilities.kuCli, authEnv: capabilities.authEnv },
      diagramCount,
      hardBlock: hardBlock ? `目标文档包含 ${diagramCount} 个原生流程图，覆盖发布将替换它们` : null,
      boldHazards: findings(meta.bold_hazards),
      jsxWarnings: findings(meta.jsx_line_warnings),
      nonImageLocalLinks: findings(meta.non_image_local_links),
      longHeadings: findings(meta.long_headings),
      warnings: [...warnings, ...(Array.isArray(meta.warnings) ? meta.warnings as string[] : []), ...(converted.ok ? [] : [converted.stderr || "离线格式审计失败"])],
      meta,
    };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export function publishIdempotencyKey(payload: KuPublishPayload): string {
  const doc = payload.mode === "create" ? "create" : payload.docId || "missing";
  return createHash("sha256").update(`publish:baidu-ku:${payload.slug}:${doc}`).digest("hex");
}

export function publishTargetFromResult(slug: string, jobId: string, payload: KuPublishPayload, result: Record<string, unknown>): Omit<PublishTargetRecord, "createdAt" | "updatedAt"> {
  return {
    slug,
    target: "baidu-ku" as const,
    remoteId: String(result.docId ?? payload.docId ?? ""),
    remoteUrl: typeof result.docUrl === "string" ? result.docUrl : null,
    repoId: payload.repoId ?? null,
    parentDocId: payload.parentDocId ?? null,
    lastJobId: jobId,
    lastPayloadHash: typeof result.payloadHash === "string" ? result.payloadHash : null,
    lastVerifiedAt: new Date().toISOString(),
  };
}
