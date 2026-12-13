import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { JobHandler } from "../types";
import { publishMarkdown, publishTargetFromResult, resolveKuBin, runKuPreflight } from "../../export/server";

const payloadSchema = z.object({
  slug: z.string().min(1),
  mode: z.enum(["update", "create"]),
  docId: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  repoId: z.string().min(1).optional(),
  parentDocId: z.string().min(1).optional(),
  username: z.string().min(1),
  notes: z.array(z.any()).optional(),
  noteIds: z.array(z.string()).optional(),
  includeNotes: z.boolean().optional(),
  includeReplies: z.boolean().optional(),
  confirmDiagramOverwrite: z.boolean().optional(),
  reuseExistingImages: z.boolean().optional(),
  kuBinPath: z.string().optional(),
});

type JsonRecord = Record<string, unknown>;

function terminateProcessTree(child: { pid?: number; kill: () => boolean }) {
  if (process.platform !== "win32" && child.pid) {
    try {
      process.kill(-child.pid, "SIGTERM");
      return;
    } catch {}
  }
  child.kill();
}

function permanent(message: string): Error {
  const error = new Error(message) as Error & { retryable?: boolean };
  error.retryable = false;
  return error;
}

function authFailure(text: string): boolean {
  return /\b(?:401|403)\b| unauthorized |forbidden|认证|鉴权/i.test(text);
}

function jsonObject(stdout: string): JsonRecord | null {
  const start = stdout.indexOf("{");
  if (start < 0) return null;
  try { return JSON.parse(stdout.slice(start)) as JsonRecord; } catch { return null; }
}

async function runKuCreate(kuBin: string, payload: z.infer<typeof payloadSchema>, signal: AbortSignal): Promise<{ docId: string; docUrl?: string }> {
  const args = [kuBin, "create-doc", "--create-mode=empty", "--title", payload.title ?? ""];
  if (payload.repoId) args.push("--repo-id", payload.repoId);
  if (payload.parentDocId) args.push("--parent-doc-id", payload.parentDocId);
  return new Promise((resolvePromise, reject) => {
    const child = spawn("bash", args, { stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    let stdout = "";
    let stderr = "";
    const abort = () => terminateProcessTree(child);
    signal.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted) return reject(new Error("任务已取消"));
      const text = `${stdout}\n${stderr}`;
      if (code !== 0) {
        const message = `创建知识库文档失败：${text.slice(-500)}`;
        return reject(authFailure(text) ? permanent("知识库认证失败（401/403）。请通过 ugate-auth 重新登录后重试。") : new Error(message));
      }
      const parsed = jsonObject(stdout);
      const result = parsed?.result as JsonRecord | undefined;
      const docId = String(result?.docGuid ?? result?.docId ?? "");
      if (!docId) return reject(new Error(`创建知识库文档失败：返回中缺少 docGuid`));
      resolvePromise({ docId, docUrl: typeof result?.url === "string" ? result.url : undefined });
    });
  });
}

async function runBridge(args: string[], ctx: { signal: AbortSignal; log: (level: "info" | "warn" | "error", message: string) => void }): Promise<JsonRecord> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("python3", args, { stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    let buffer = "";
    let stderr = "";
    let final: JsonRecord | null = null;
    const abort = () => {
      ctx.log("warn", "收到取消请求，正在终止 Ku 发布子进程；若覆盖发布已开始，远端文档可能已被更新");
      terminateProcessTree(child);
    };
    ctx.signal.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const event = JSON.parse(line) as JsonRecord;
          if (event.type === "progress") ctx.log("info", `[${String(event.stage ?? "ku")}] ${String(event.message ?? "")}`);
          if (event.type === "result") final = event;
        } catch {
          ctx.log("info", line);
        }
      }
    });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      ctx.signal.removeEventListener("abort", abort);
      if (ctx.signal.aborted) return reject(new Error("任务已取消"));
      if (code !== 0 || !final || final.ok !== true) {
        const errorText = String((final as JsonRecord | null)?.error ?? stderr ?? "Ku 发布桥接失败");
        return reject(authFailure(errorText) ? permanent("知识库认证失败（401/403）。请通过 ugate-auth 重新登录后重试。") : new Error(errorText));
      }
      resolvePromise(final);
    });
  });
}

export const publishBaiduKuHandler: JobHandler<z.infer<typeof payloadSchema>, JsonRecord> = {
  type: "publish_baidu_ku",
  payloadSchema,
  async execute(ctx) {
    const payload = { ...ctx.payload };
    if (payload.mode === "update" && !payload.docId) throw permanent("更新发布缺少 docId");
    if (payload.mode === "create" && !payload.title) throw permanent("创建发布缺少标题");
    const settings = ctx.state.getPublishSettings();
    payload.username = payload.username || settings.uuapUsername || "";
    payload.repoId ||= settings.kuRepoId;
    payload.parentDocId ||= settings.kuParentDocId;
    payload.kuBinPath = resolveKuBin(settings, payload.kuBinPath);
    if (!payload.username) throw permanent("缺少 uuapUsername，请先填写发布设置");
    if (!existsSync(payload.kuBinPath)) throw permanent(`未找到 ku CLI：${payload.kuBinPath}`);

    const preflight = await runKuPreflight(process.cwd(), ctx.state, payload);
    if (preflight.hardBlock) throw permanent(`${preflight.hardBlock}；请勾选确认覆盖流程图后重试`);

    const staging = join(process.cwd(), ".data", "staging", ctx.job.id);
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    try {
      const { markdown, articleDir } = await publishMarkdown(process.cwd(), ctx.state, payload);
      const assets = join(articleDir, "assets");
      if (existsSync(assets)) cpSync(assets, join(staging, "assets"), { recursive: true });
      const input = join(staging, "input.md");
      const converted = join(staging, "ku-payload.md");
      const meta = join(staging, "ku-meta.json");
      const cache = join(process.cwd(), ".data", "ku-image-cache.json");
      writeFileSync(input, markdown, "utf8");

      let docId = payload.docId ?? "";
      let createUrl: string | undefined;
      if (payload.mode === "create") {
        ctx.log("info", "创建空知识库文档");
        const created = await runKuCreate(payload.kuBinPath, payload, ctx.signal);
        docId = created.docId;
        createUrl = created.docUrl;
        ctx.log("info", `已创建知识库文档：${docId}`);
      }

      const bridge = join(process.cwd(), "scripts/publish/ku_bridge.py");
      const prepareArgs = [
        bridge, "prepare",
        "--input", input,
        "--doc-id", docId,
        "--output", converted,
        "--meta", meta,
        "--img-cache", cache,
        "--upload-images",
        "--ku-bin", payload.kuBinPath,
      ];
      if (payload.reuseExistingImages !== false) prepareArgs.push("--reuse-existing-images");
      const prepared = await runBridge(prepareArgs, ctx);
      if (prepared.ok !== true) throw new Error("Ku Markdown 转换失败");

      const publishArgs = [
        bridge, "publish",
        "--doc-id", docId,
        "--username", payload.username,
        "--markdown", converted,
        "--meta", meta,
        "--wait", process.env.KU_VERIFY_WAIT ?? "15",
        "--retries", process.env.KU_VERIFY_RETRIES ?? "4",
        "--ku-bin", payload.kuBinPath,
      ];
      if (payload.confirmDiagramOverwrite === true) publishArgs.push("--allow-diagram-overwrite");
      const published = await runBridge(publishArgs, ctx);
      const outputMarkdown = existsSync(converted) ? readFileSync(converted, "utf8") : markdown;
      const payloadHash = createHash("sha256").update(outputMarkdown).digest("hex");
      const result: JsonRecord = {
        ...published,
        docId,
        docUrl: createUrl ?? published.docUrl,
        payloadHash,
      };
      ctx.state.upsertPublishTarget(publishTargetFromResult(payload.slug, ctx.job.id, payload, result));
      return result;
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  },
};
