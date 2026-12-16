import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { kuPublishSystemPrompt } from "../../harness/prompts";
import { ProviderRateLimit } from "../../harness/rate-limit";
import { getHarnessAdapter } from "../../harness/registry";
import { isFullKuDocUrl, publishMarkdown, publishTargetFromResult, queryKuDocUrl, queryKuUserInfo, resolveKuBin, resolveUuapUsername, runKuPreflight } from "../../export/server";
import type { JobHandler } from "../types";

const payloadSchema = z.object({
  slug: z.string().min(1),
  mode: z.enum(["update", "create"]),
  docId: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  repoId: z.string().min(1).optional(),
  parentDocId: z.string().min(1).optional(),
  username: z.string().optional(),
  notes: z.array(z.any()).optional(),
  noteIds: z.array(z.string()).optional(),
  includeNotes: z.boolean().optional(),
  includeReplies: z.boolean().optional(),
  confirmDiagramOverwrite: z.boolean().optional(),
  reuseExistingImages: z.boolean().optional(),
  kuBinPath: z.string().optional(),
});

type JsonRecord = Record<string, unknown>;

function permanent(message: string): Error {
  const error = new Error(message) as Error & { retryable?: boolean };
  error.retryable = false;
  return error;
}

function redactSecrets(text: string): string {
  return text
    .replace(/((?:token|secret|password|passwd|cookie|ak|sk|access[_-]?key|secret[_-]?key)\s*[=:]\s*)[^\s,;]+/gi, "$1[redacted]")
    .replace(/((?:token|secret|password|ak|sk)=)[^&\s]+/gi, "$1[redacted]");
}

function authFailure(text: string): boolean {
  return /\b(?:401|403)\b|unauthorized|forbidden|认证|鉴权/i.test(text);
}

function parseDshJson(output: string): JsonRecord | null {
  const trimmed = output.trim();
  try {
    const direct = JSON.parse(trimmed) as unknown;
    if (direct && typeof direct === "object" && !Array.isArray(direct)) return direct as JsonRecord;
  } catch {}
  const fenceRegex = /```(?:json)?\s*(\{[\s\S]*?\})\s*```/g;
  let last: JsonRecord | null = null;
  for (const match of trimmed.matchAll(fenceRegex)) {
    try {
      const parsed = JSON.parse(match[1]!) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) last = parsed as JsonRecord;
    } catch {}
  }
  if (last) return last;
  for (let idx = trimmed.lastIndexOf("{"); idx >= 0; idx = trimmed.lastIndexOf("{", idx - 1)) {
    try {
      const parsed = JSON.parse(trimmed.slice(idx)) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as JsonRecord;
        if ("ok" in record || "docId" in record) return record;
      }
    } catch {}
  }
  return null;
}

function buildPublishPrompt(args: {
  payload: z.infer<typeof payloadSchema>;
  articleTitle: string;
  staging: string;
  input: string;
  output: string;
  meta: string;
  cache: string;
  scriptsDir: string;
  kuBin: string;
  waitSec: string;
  retries: string;
  existingDocUrl?: string;
}): string {
  const reuse = args.payload.reuseExistingImages !== false;
  const allowDiagram = args.payload.confirmDiagramOverwrite === true;
  const params = {
    slug: args.payload.slug,
    articleTitle: args.articleTitle,
    mode: args.payload.mode,
    docId: args.payload.docId ?? null,
    title: args.payload.title ?? args.articleTitle,
    repoId: args.payload.repoId ?? null,
    parentDocId: args.payload.parentDocId ?? null,
    username: args.payload.username,
    existingDocUrl: args.existingDocUrl ?? null,
    reuseExistingImages: reuse,
    confirmDiagramOverwrite: allowDiagram,
    verifyWaitSec: args.waitSec,
    verifyRetries: args.retries,
    paths: {
      stagingDir: args.staging,
      inputMarkdown: args.input,
      outputMarkdown: args.output,
      metaJson: args.meta,
      imageCacheJson: args.cache,
      mdToKuScript: join(args.scriptsDir, "md_to_ku.py"),
      verifyScript: join(args.scriptsDir, "ku_publish_verify.py"),
      kuBin: args.kuBin,
    },
  };
  return [
    "请按照 `ku-md-upload` 规范，将暂存目录中的文章发布到如流知识库（Ku）并完成 JSON 回读验证。",
    "",
    "任务参数：",
    "```json",
    JSON.stringify(params, null, 2),
    "```",
    "",
    "执行要求：",
    "1. 仅读取和修改 stagingDir 下的 `inputMarkdown` 及产物文件，绝不修改原文章目录。",
    "2. 在任何转换前，先按 `mermaid-diagram-specialist` 审查并直接打磨 `inputMarkdown` 中的所有 Mermaid/UML 图：接口/所有权用 `classDiagram`，跨组件调用/事件时间线用 `sequenceDiagram`，状态机用 `stateDiagram-v2`，schema/实体用 `erDiagram`，UML 组件/部署/活动图用 `flowchart TD` + `subgraph`；单图 ≤ 8 节点、标签 ≤ 12 个汉字、分支标签 ≤ 6 字、补 `accTitle`，密集 ASCII 架构/UML 块应改写成准确 Mermaid，禁止 `<br/>`/`style`/`classDef`/`click` 等破坏渲染的语法。",
    "3. 若 `mode == \"create\"`，先用 `bash <kuBin> create-doc --create-mode=empty --title ...`（可选 `--repo-id` / `--parent-doc-id`）创建空文档并获取 `docGuid` 与完整 `result.url`。",
    "4. 若 `mode == \"update\"`，先用 `bash <kuBin> query-content --doc-id <docId> --protocol json` 确认是否存在原生 `type: \"diagram\"`；若存在且 `confirmDiagramOverwrite != true`，立即中止并返回 `ok: false`。",
    "5. 先运行 `python3 <mdToKuScript> --input <inputMarkdown> --doc-id <docId> --output <outputMarkdown> --meta <metaJson> --ku-bin <kuBin> --dry`，根据规范直接修复 `inputMarkdown` 中的 Knowledge Sea 专属阅读标记（`==...==`、`::...::`）、粗体隐患（`bold_hazards`）、过长标题（`long_headings`）、JSX 裸 `<` 行警告及失效本地非图片链接，并在 `fixesApplied` 中简述修改。",
    `6. 再运行 \`python3 <mdToKuScript>\` 带 \`--img-cache <imageCacheJson> --upload-images${reuse ? " --reuse-existing-images" : ""}\` 生成最终 \`<outputMarkdown>\` 和 \`<metaJson>\`。`,
    `7. 最后运行 \`python3 <verifyScript> --doc-id <docId> --username <username> --markdown <outputMarkdown> --meta <metaJson> --wait <verifyWaitSec> --retries <verifyRetries> --ku-bin <kuBin>${allowDiagram ? " --allow-diagram-overwrite" : ""}\`，必须等待退出码 0 且回读 \`VERIFIED\` 通过。`,
    "8. 最终 JSON 必须包含 `docId` 和完整可点击 `docUrl`（`https://ku.baidu-int.com/knowledge/<spaceGuid>/<groupGuid>/<repositoryGuid>/<docGuid>` 4 段路径）；create 优先用 `create-doc` 的 `result.url`，缺失时执行 `query-content --show-doc-info=true --protocol json` 提取 `docInfo.url`/`url`/`docUrl`，update 可使用任务参数里的 `existingDocUrl` 作为已验证 fallback。严禁返回 1 段 `/knowledge/<docId>` 链接。",
    "9. 全程严禁打印或返回任何 token/AK/SK/cookie；最终仅输出约定的 JSON 对象。",
  ].join("\n");
}

export const publishBaiduKuHandler: JobHandler<z.infer<typeof payloadSchema>, JsonRecord> = {
  type: "publish_baidu_ku",
  payloadSchema,
  async execute(ctx) {
    const payload = { ...ctx.payload };
    if (payload.mode === "update" && !payload.docId) throw permanent("更新发布缺少 docId");
    if (payload.mode === "create" && !payload.title) throw permanent("创建发布缺少标题");
    const settings = ctx.state.getPublishSettings();
    payload.username = resolveUuapUsername(settings, payload.username) ?? "";
    payload.repoId ||= settings.kuRepoId;
    payload.parentDocId ||= settings.kuParentDocId;
    payload.kuBinPath = resolveKuBin(settings, payload.kuBinPath);
    if (!payload.username) throw permanent("未检测到本机 UUAP 账号，请填写 UUAP username");
    if (!existsSync(payload.kuBinPath)) throw permanent(`未找到 ku CLI：${payload.kuBinPath}`);
    if (payload.mode === "create" && !payload.repoId) {
      const info = await queryKuUserInfo(payload.kuBinPath, payload.username);
      const personalRepo = (info?.userPersonalRepo as Record<string, unknown> | undefined)?.repositoryGuid;
      if (typeof personalRepo === "string" && personalRepo.trim()) payload.repoId = personalRepo.trim();
    }

    const savedTarget = ctx.state.getPublishTarget(payload.slug, "baidu-ku");
    const existingDocUrl = payload.docId && savedTarget?.remoteId === payload.docId && typeof savedTarget.remoteUrl === "string" && isFullKuDocUrl(savedTarget.remoteUrl, payload.docId)
      ? savedTarget.remoteUrl
      : undefined;

    // Defense-in-depth native <diagram> guard before invoking DSH.
    const preflight = await runKuPreflight(process.cwd(), ctx.state, payload);
    if (preflight.hardBlock) throw permanent(`${preflight.hardBlock}；请勾选确认覆盖流程图后重试`);

    const staging = join(process.cwd(), ".data", "staging", ctx.job.id);
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    try {
      const { markdown, articleDir, articleTitle } = await publishMarkdown(process.cwd(), ctx.state, payload);
      const assets = join(articleDir, "assets");
      if (existsSync(assets)) cpSync(assets, join(staging, "assets"), { recursive: true });
      const input = join(staging, "input.md");
      const converted = join(staging, "ku-payload.md");
      const meta = join(staging, "ku-meta.json");
      const cache = join(process.cwd(), ".data", "ku-image-cache.json");
      writeFileSync(input, markdown, "utf8");

      const adapter = getHarnessAdapter(ctx.profile.adapter);
      const userPrompt = buildPublishPrompt({
        payload,
        articleTitle,
        staging,
        input,
        output: converted,
        meta,
        cache,
        scriptsDir: join(process.cwd(), "scripts", "publish"),
        kuBin: payload.kuBinPath,
        waitSec: process.env.KU_VERIFY_WAIT ?? "15",
        retries: process.env.KU_VERIFY_RETRIES ?? "4",
        existingDocUrl,
      });

      let dshResult: Awaited<ReturnType<typeof adapter.run>>;
      try {
        dshResult = await adapter.run({
          jobId: ctx.job.id,
          jobType: ctx.job.type,
          profile: ctx.profile,
          systemPrompt: kuPublishSystemPrompt(),
          userPrompt,
          articleTitle,
          repos: [],
          workingDir: staging,
          signal: ctx.signal,
          onLog: ctx.log,
        });
      } catch (error) {
        if (error instanceof ProviderRateLimit) throw error;
        const clean = redactSecrets((error as Error).message);
        if (authFailure(clean)) throw permanent("知识库认证失败（401/403）。请通过 ugate-auth 重新登录后重试。");
        const wrapped = new Error(clean) as Error & { retryable?: boolean };
        wrapped.retryable = (error as { retryable?: boolean }).retryable;
        throw wrapped;
      }
      if (ctx.signal.aborted) throw new Error("任务已取消或超时");

      const parsed = parseDshJson(dshResult.outputText);
      if (!parsed) throw new Error(`DSH 未返回可解析的 Ku 发布 JSON 结果：${redactSecrets(dshResult.outputText.slice(0, 300))}`);
      if (parsed.ok !== true || parsed.verified !== true) {
        const errText = redactSecrets(typeof parsed.error === "string" && parsed.error ? parsed.error : "DSH 发布未通过 Ku 回读验证");
        if (authFailure(errText)) throw permanent("知识库认证失败（401/403）。请通过 ugate-auth 重新登录后重试。");
        if (errText.includes("原生流程图") || errText.includes("diagram")) throw permanent(errText);
        throw new Error(errText);
      }

      const docId = (typeof parsed.docId === "string" && parsed.docId.trim()) ? parsed.docId.trim() : (payload.docId ?? "");
      if (!docId) throw new Error("DSH 返回缺少 docId");
      const parsedDocUrl = typeof parsed.docUrl === "string" && isFullKuDocUrl(parsed.docUrl, docId) ? parsed.docUrl.trim() : null;
      const docUrl = parsedDocUrl ?? existingDocUrl ?? await queryKuDocUrl(payload.kuBinPath, docId, payload.username);
      if (!docUrl) throw new Error("Ku 发布已验证，但无法解析完整 4 段文档链接；请检查 query-content --show-doc-info=true 返回");

      const outputMarkdown = existsSync(converted) ? readFileSync(converted, "utf8") : markdown;
      const payloadHash = createHash("sha256").update(outputMarkdown).digest("hex");
      let metaValue: unknown = parsed.meta ?? {};
      if (existsSync(meta)) {
        try { metaValue = JSON.parse(readFileSync(meta, "utf8")); } catch {}
      }

      const result: JsonRecord = {
        ok: true,
        engine: "dsh",
        slug: payload.slug,
        title: articleTitle,
        mode: payload.mode,
        docId,
        docUrl,
        verified: true,
        verifiedCounts: parsed.verifiedCounts ?? {},
        fixesApplied: Array.isArray(parsed.fixesApplied) ? parsed.fixesApplied : [],
        warnings: Array.isArray(parsed.warnings) ? parsed.warnings : [],
        meta: metaValue,
        payloadHash,
      };
      ctx.state.upsertPublishTarget(publishTargetFromResult(payload.slug, ctx.job.id, payload, result));
      return result;
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  },
};
