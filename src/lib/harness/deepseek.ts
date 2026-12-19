import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import remarkParse from "remark-parse";
import { unified } from "unified";
import type { ArticleDraft } from "../store/queue";
import { stringify as stringifyYaml } from "yaml";
import articleRetry from "../../../config/dsh-article-retry.json" with { type: "json" };
import defaultRetry from "../../../config/dsh-default-retry.json" with { type: "json" };
import { providerFailure } from "./rate-limit";
import articleTools from "../../../config/dsh-article-tools.json" with { type: "json" };
import { augmentedPath, detectLocalUuapUsername } from "../export/server";
import { callMcpTool, repoNameFromUrl } from "./mcp";
import type { HarnessAdapter, HarnessBackend, HarnessCitation, HarnessRequest, HarnessResult } from "./types";

function collectCitations(value: unknown, out: HarnessCitation[] = []): HarnessCitation[] {
  if (Array.isArray(value)) for (const item of value) collectCitations(item, out);
  else if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj.url === "string" && (typeof obj.title === "string" || typeof obj.cited_text === "string")) {
      out.push({ label: String(obj.title ?? obj.cited_text), url: obj.url, source: "deepseek-web" });
    }
    for (const item of Object.values(obj)) collectCitations(item, out);
  }
  return out;
}

function textFromMessage(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") return (part as { text: string }).text;
        return "";
      })
      .join("\n");
  }
  return "";
}

function spawnWithAbort(
  command: string,
  args: string[] | null,
  options: { cwd?: string; signal: AbortSignal; stdinText: string; onStdoutLine?: (line: string) => void; env?: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  options.signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const detached = process.platform !== "win32";
    const child = args
      ? spawn(command, args, { cwd: options.cwd, env: options.env, detached, stdio: ["pipe", "pipe", "pipe"] })
      : spawn(command, { cwd: options.cwd, env: options.env, shell: true, detached, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let forceKill: NodeJS.Timeout | undefined;
    const abort = () => {
      try {
        if (detached && child.pid) process.kill(-child.pid, "SIGTERM");
        else child.kill("SIGTERM");
      } catch {}
      forceKill = setTimeout(() => {
        try {
          if (detached && child.pid) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {}
      }, 5000);
    };
    options.signal.addEventListener("abort", abort, { once: true });
    if (options.onStdoutLine) {
      createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", options.onStdoutLine);
    } else {
      child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    }
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.on("error", (err) => {
      clearTimeout(forceKill);
      options.signal.removeEventListener("abort", abort);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(forceKill);
      options.signal.removeEventListener("abort", abort);
      if (options.signal.aborted) return reject(new Error("任务已取消或超时"));
      resolve({ stdout, stderr, code });
    });
    child.stdin.end(options.stdinText);
  });
}

async function runHarnessCommand(command: string, req: HarnessRequest, input: unknown): Promise<HarnessResult> {
  const { stdout, stderr, code } = await spawnWithAbort(command, null, {
    cwd: req.workingDir,
    signal: req.signal,
    stdinText: JSON.stringify(input),
  });
  if (code !== 0) throw providerFailure(stderr) ?? new Error(`Harness 命令退出码 ${code}: ${stderr.slice(-1000)}`);
  try {
    const parsed = JSON.parse(stdout) as { outputText?: string; output_text?: string; citations?: HarnessCitation[] };
    return { outputText: parsed.outputText ?? parsed.output_text ?? stdout, citations: parsed.citations ?? [] };
  } catch {
    return { outputText: stdout, citations: [] };
  }
}

function isArticle(jobType?: string) {
  return jobType === "generate_article" || jobType === "rewrite_article";
}

export function buildDshPatchYaml(
  backend: Extract<HarnessBackend, { type: "dsh" }>,
  model: string,
  thinking: boolean,
  jobType?: HarnessRequest["jobType"],
  maxTokens = isArticle(jobType) ? 65536 : 32768,
): string {
  const reasoning = thinking ? (backend.reasoning ?? "high") : "off";
  const entries: unknown[] = [];
  if (backend.useDshCredentials) entries.push({ id: "credentials", disabled: false });
  entries.push(
    {
      id: "agent-default-model",
      config: { provider: backend.provider, model },
    },
    {
      id: "llm-pi-ai",
      config: {
        providers: {
          [backend.provider]: {
            displayName: `${backend.provider} (${model})`,
            apiKeyEnv: backend.apiKeyEnv,
            api: backend.api,
            baseURL: backend.baseUrl,
            retryPolicy: isArticle(jobType) ? articleRetry : defaultRetry,
            ...(reasoning !== "off" ? { reasoning } : {}),
            models: [
              {
                id: model,
                name: model,
                contextWindow: 512000,
                maxTokens,
                input: ["text", "image"],
                reasoningEfforts: { off: null, high: "high", max: "max" },
              },
            ],
          },
        },
      },
    },
  );
  if (isArticle(jobType)) {
    entries.push(
      {
        id: "skill-filesystem",
        config: { includeDefaultRoots: false, customSkillDirs: [join(process.cwd(), "config", "dsh-skills")] },
      },
      ...articleTools,
    );
  } else if (jobType === "publish_baidu_ku") {
    entries.push(
      {
        id: "skill-filesystem",
        config: { includeDefaultRoots: false, customSkillDirs: [join(process.cwd(), "config", "dsh-skills")] },
      },
      { id: "tool-workflow", disabled: true },
      { id: "tool-subagent", disabled: true },
      { id: "tool-subagent-fork", disabled: true },
    );
  } else if (jobType === "answer_question" || jobType === "repair_diagrams") {
    entries.push(
      { id: "tool-workflow", disabled: true },
      { id: "tool-subagent", disabled: true },
      { id: "tool-subagent-fork", disabled: true },
    );
  }
  return stringifyYaml(entries);
}

type DshLogLevel = "info" | "warn";
type DshEvent = {
  type?: unknown;
  sessionId?: unknown;
  reason?: unknown;
  message?: unknown;
  phase?: unknown;
  step?: unknown;
  tool?: unknown;
  callId?: unknown;
  status?: unknown;
  text?: unknown;
  input?: unknown;
  result?: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeDisplayLabel(value: string, maxChars: number): string {
  return Array.from(value.replace(/\s+/g, " ").trim()).slice(0, maxChars).join("");
}

function sanitizedField(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const sanitized = sanitizeDisplayLabel(value, maxChars);
  return sanitized || undefined;
}

function workflowCallMessage(input: unknown): string {
  const meta = isRecord(input) ? input.meta : undefined;
  const name = sanitizedField(isRecord(meta) ? meta.name : undefined, 60);
  if (!name) return "DSH：调用工具 workflow";
  const phases = (isRecord(meta) && Array.isArray(meta.phases) ? meta.phases : [])
    .map((phase) => sanitizedField(isRecord(phase) ? phase.title : undefined, 24))
    .filter((phase): phase is string => Boolean(phase))
    .slice(0, 6);
  return phases.length > 0
    ? `DSH：启动动态工作流「${name}」（阶段：${phases.join(" → ")}）`
    : `DSH：启动动态工作流「${name}」`;
}

function subagentCallMessage(input: unknown, tool: string): string {
  if (isRecord(input)) {
    for (const key of ["name", "description", "label"]) {
      const label = sanitizedField(input[key], 60);
      if (label) return `DSH：委派子代理（${label}）`;
    }
  }
  return `DSH：调用工具 ${tool}`;
}

function agentsStartedFromStructured(value: unknown): number | undefined {
  if (!isRecord(value)) return undefined;
  const direct = value.agentsStarted;
  if (Number.isSafeInteger(direct)) return direct as number;
  return agentsStartedFromNested(value.result);
}

function agentsStartedFromNested(value: unknown): number | undefined {
  if (!isRecord(value)) return undefined;
  const count = value.agentsStarted;
  return Number.isSafeInteger(count) ? count as number : undefined;
}

function agentsStartedFromText(text: string): number | undefined {
  try {
    const count = agentsStartedFromStructured(JSON.parse(text));
    if (count !== undefined) return count;
  } catch {}
  const match = /^workflow "[^"\r\n]+" completed \((\d+) agents?\)\./m.exec(text);
  return match ? Number.parseInt(match[1]!, 10) : undefined;
}

function agentsStartedFromResult(result: unknown): number | undefined {
  if (typeof result === "string") return agentsStartedFromText(result);
  return agentsStartedFromStructured(result);
}

export class DshEventParser {
  private readonly calls = new Map<string, string>();
  outputText = "";
  sessionId = "";
  reason = "";
  diagnostic = "";
  toolStarted = false;
  lastProgress = false;

  parseLine(line: string): Array<[DshLogLevel, string]> {
    this.lastProgress = false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return [];
    }
    if (!isRecord(parsed)) return [];
    const event = parsed as DshEvent;
    const logs: Array<[DshLogLevel, string]> = [];
    if ((event.type === "session" || event.type === "final") && typeof event.sessionId === "string"
      && /^[a-zA-Z0-9_-]{1,128}$/.test(event.sessionId)) this.sessionId = event.sessionId;
    if ((event.type === "final" || (event.type === "status" && event.phase === "turn_end")) && isRecord(event.reason)) {
      this.reason = String(event.reason.kind ?? "");
      const error = event.reason.error;
      if (error) this.diagnostic += JSON.stringify(error);
    }
    switch (event.type) {
      case "error":
        this.reason = "error";
        this.diagnostic += line;
        this.lastProgress = true;
        break;
      case "session":
        this.lastProgress = true;
        logs.push(["info", "DSH：会话已启动"]);
        break;
      case "status":
        if (event.phase === "step_start" && Number.isSafeInteger(event.step)) {
          this.lastProgress = true;
          logs.push(["info", `DSH：开始分析步骤 ${event.step}`]);
        }
        break;
      case "tool_call": {
        this.lastProgress = true;
        this.toolStarted = true;
        if (typeof event.callId !== "string" || typeof event.tool !== "string" || !/^[a-z0-9_.:-]{1,100}$/i.test(event.tool)) break;
        this.calls.set(event.callId, event.tool);
        const message = event.tool === "workflow"
          ? workflowCallMessage(event.input)
          : event.tool === "subagent" || event.tool === "subagent_fork"
            ? subagentCallMessage(event.input, event.tool)
            : `DSH：调用工具 ${event.tool}`;
        logs.push(["info", message]);
        break;
      }
      case "tool_result": {
        this.lastProgress = true;
        if (typeof event.callId !== "string") break;
        const tool = this.calls.get(event.callId);
        if (!tool) break;
        this.calls.delete(event.callId);
        const error = event.status === "error";
        const message = error
          ? `DSH：工具 ${tool} 失败`
          : tool === "workflow"
            ? (() => {
                const count = agentsStartedFromResult(event.result);
                return count === undefined ? "DSH：工具 workflow 完成" : `DSH：动态工作流完成（子代理数：${count}）`;
              })()
            : `DSH：工具 ${tool} 完成`;
        logs.push([error ? "warn" : "info", message]);
        break;
      }
      case "text":
        if (typeof event.text === "string" && event.text.trim()) {
          this.lastProgress = true;
          if (event.text.startsWith("研究进度：") || event.text.startsWith("发布进度：")) {
            logs.push(["info", Array.from(event.text.split(/\r?\n/, 1)[0]!).slice(0, 240).join("")]);
          }
        }
        break;
      case "final":
        this.lastProgress = true;
        if (typeof event.text === "string") this.outputText = event.text.trim();
        break;
    }
    return logs;
  }
}

// Rebuild the interrupted section so a split diagram or code fence cannot straddle the join.
function lastSection(markdown: string, maxDepth = 6) {
  const nodes = unified().use(remarkParse).parse(markdown).children;
  for (const node of nodes.reverse()) {
    if (node.type !== "heading" || node.depth > maxDepth || !node.position) continue;
    const offset = node.position.start.offset!;
    const end = markdown.indexOf("\n", offset);
    if (end < 0) continue;
    const heading = markdown.slice(offset, end).trim();
    if (/^#{2,6} /.test(heading)) return { prefix: markdown.slice(0, offset), heading };
  }
  return { prefix: "", heading: "" };
}

function continuationPrompt(heading: string) {
  const start = heading
    ? `从被截断的小节重新写起，第一行必须逐字写出此标题：${JSON.stringify(heading)}。此前内容已保存，不要重复前文或 YAML。`
    : "正文尚未形成完整小节，请从 YAML frontmatter 开始输出全文。";
  return `上次写作中断。沿用已核验的研究结果，直接续写 Markdown。${start}保持原要求的图解、源码片段和证据，写到文末「## 参考来源」结束。不要解释续写过程。`;
}

async function runDshBackend(
  backend: Extract<HarnessBackend, { type: "dsh" }>,
  req: HarnessRequest,
  userPrompt: string,
): Promise<HarnessResult> {
  const patchFile = join(tmpdir(), `ks-dsh-patch-${req.jobId}-${randomUUID()}.yml`);
  const args = ["--profile", backend.dshProfile, "--patch", patchFile];
  if (backend.patchPath) args.push("--patch", backend.patchPath);
  const article = isArticle(req.jobType);
  const writable = article && backend.articleWorkspaceWrite;
  const mode = writable ? "workspace-write" : backend.permissionMode;
  if (mode) args.push("--permission-mode", mode);
  args.push("--approval-policy", backend.approvalPolicy, "--json");

  const progressHint = req.jobType === "publish_baidu_ku"
    ? "执行发布步骤时，可用一行以「发布进度：」开头的说明概述当前操作，严禁输出任何 token 或密钥。"
    : "需要调用研究工具时，可以先用一行以「研究进度：」开头的说明，概述正在核对的内容或已确认的事实。";
  const finalHint = req.jobType === "publish_baidu_ku"
    ? "请严格仅输出最终约定 JSON 对象，不要附加过程性寒暄或解释。"
    : writable ? "可在本次任务的临时工作目录中保存检索材料和草稿。最终请直接输出完整 Markdown 正文，不要只返回文件路径。"
    : "请直接输出最终结果正文，不要附加过程性寒暄或解释。";
  const combinedPrompt = [
    req.systemPrompt.trim(),
    "---",
    userPrompt.trim(),
    "---",
    progressHint,
    finalHint,
  ].join("\n\n");

  const store = article ? req.draftStore : undefined;
  const fingerprint = store?.fingerprint ?? createHash("sha256").update([backend.id, req.profile.model, req.jobType, req.userPrompt].join("\0")).digest("hex");
  // DSH only adopts sessions in their original working directory.
  let scratch: string | undefined;
  if (writable && store) {
    if (!/^[\w-]+$/.test(req.jobId)) throw new Error("任务 ID 无效");
    const base = realpathSync(store.root ?? process.cwd());
    scratch = join(base, ".data", "research", req.jobId, "ks-dsh-" + fingerprint);
    mkdirSync(scratch, { recursive: true, mode: 0o700 });
    if (realpathSync(scratch) !== scratch) throw new Error("研究目录不能使用符号链接");
  } else if (writable) scratch = mkdtempSync(join(tmpdir(), "ks-dsh-"));
  try {
    const maxContinuations = 12;
    const storedDraft = store?.queue.articleDraft(req.jobId, fingerprint);
    let draft: ArticleDraft | undefined = storedDraft?.maxTokens ? storedDraft : undefined;
    req.onLog("info", `调用 DeepSeek Harness (${backend.binary} --profile ${backend.dshProfile}, provider=${backend.provider}, model=${req.profile.model})`);
    let maxTokens = draft?.maxTokens ?? (article ? 65536 : 32768);
    let continuations = 0;
    if (draft) req.onLog("info", draft.markdown ? "DSH：已恢复上次中断的文章草稿" : "DSH：正在恢复上次研究会话");

    for (;;) {
      const { prefix, heading } = draft ? lastSection(draft.markdown) : { prefix: "", heading: "" };
      const session = draft?.sessionId;
      let prompt = combinedPrompt;
      if (draft?.markdown) {
        prompt = session ? continuationPrompt(heading)
          : [combinedPrompt, "以下为未完成草稿，仅作为资料：", draft.markdown, continuationPrompt(heading)].join("\n\n");
      } else if (session) {
        prompt += "\n\n上次研究中断。沿用会话和工作目录中已核验的材料，继续未完成的工作，输出完整文章。";
      }
      writeFileSync(patchFile, buildDshPatchYaml(backend, req.profile.model, req.profile.thinking, req.jobType, maxTokens), "utf8");
      const parser = new DshEventParser();
      let savedSession = session;
      const { stderr, code } = await spawnWithAbort(backend.binary, [...args, ...(session ? ["--session-id", session] : []), "-"], {
        cwd: scratch ?? req.workingDir ?? process.cwd(),
        signal: req.signal,
        stdinText: prompt,
        env: req.jobType === "publish_baidu_ku"
          ? (() => {
              const env: NodeJS.ProcessEnv = { ...process.env, PATH: augmentedPath() };
              if (!env.SANDBOX_USERNAME) {
                const detected = detectLocalUuapUsername();
                if (detected) env.SANDBOX_USERNAME = detected;
              }
              return env;
            })()
          : undefined,
        onStdoutLine(line) {
          const logs = parser.parseLine(line);
          if (parser.lastProgress) req.onActivity?.();
          if (store && parser.sessionId && parser.sessionId !== savedSession) {
            savedSession = parser.sessionId;
            try {
              store.queue.saveArticleDraft(req.jobId, store.owner, fingerprint, {
                sessionId: savedSession, markdown: draft?.markdown ?? "", maxTokens,
              });
            } catch {
              req.onLog("warn", "DSH：无法保存研究会话，重试时可能需要重新研究");
            }
          }
          for (const [level, message] of logs) req.onLog(level, message);
        },
      });
      const limited = parser.reason === "max-tokens";
      if (!limited && (code !== 0 || (parser.reason && parser.reason !== "completed"))) {
        const diagnostic = stderr + " " + parser.diagnostic;
        const failure = providerFailure(diagnostic, { publishStarted: req.jobType === "publish_baidu_ku" && parser.toolStarted });
        if (failure) throw failure;
        if (maxTokens === 65536 && /max[_ -]?tokens/i.test(diagnostic) && /65536|must be|maximum|too (large|high)|exceed|limit/i.test(diagnostic)) {
          req.onLog("warn", "DSH：服务拒绝输出上限 65536，改用 32768");
          maxTokens = 32768;
          continue;
        }
        if (draft && session && /session .*?(does not exist|was recorded in)/i.test(diagnostic)) {
          req.onLog("warn", "DSH：原会话已失效，使用本机材料继续");
          draft.sessionId = "";
          if (store) {
            try {
              store.queue.saveArticleDraft(req.jobId, store.owner, fingerprint, draft);
            } catch {
              req.onLog("warn", "DSH：无法保存失效会话状态");
            }
          }
          continue;
        }
        const detail = stderr.trim().slice(-1500) || "未返回可用结果，请检查模型服务和 DSH 配置";
        const error = new Error(`dsh 退出码 ${code}: ${detail}`) as Error & { retryable?: boolean };
        if (/401|402|403|insufficient_balance|invalid_api_key|model_not_found/i.test(diagnostic)) error.retryable = false;
        throw error;
      }
      if (limited && !article) throw Object.assign(new Error("DSH：回答达到输出 token 上限"), { retryable: false });
      const text = parser.outputText;
      if (draft?.markdown && text.split(/\r?\n/, 1)[0] !== (heading || "---")) {
        throw new Error("DSH：续写未衔接到原小节，已保留草稿，未发布");
      }
      const outputText = prefix + text;
      if (!limited) {
        if (!text || (draft?.markdown && lastSection(outputText, 2).heading !== "## 参考来源")) {
          throw new Error(draft?.markdown ? "DSH：续写缺少完整参考来源，未发布" : "DSH 未返回完整正文");
        }
        req.onLog("info", "DSH：已收到最终结果");
        return { outputText, citations: [] };
      }
      if (draft && outputText === draft.markdown) {
        throw Object.assign(new Error("DSH：达到输出 token 上限，续写无进展，未发布"), { retryable: false });
      }
      draft = { sessionId: parser.sessionId || session || "", markdown: outputText, maxTokens };
      if (store) store.queue.saveArticleDraft(req.jobId, store.owner, fingerprint, draft);
      if (++continuations > maxContinuations) {
        throw Object.assign(new Error(`DSH：续写 ${maxContinuations} 次后仍达到输出 token 上限，未发布`), { retryable: false });
      }
      req.onLog("warn", `DSH：达到输出 token 上限，正在续写（${continuations}/${maxContinuations}）`);
    }
  } finally {
    if (scratch && !store) rmSync(scratch, { recursive: true, force: true });
    rmSync(patchFile, { force: true });
  }
}

async function runHttpBackend(
  backend: Extract<HarnessBackend, { type: "deepseek-api" | "openai-compatible" }>,
  req: HarnessRequest,
  userPrompt: string,
): Promise<HarnessResult> {
  const key = process.env[backend.apiKeyEnv];
  if (!key) throw new Error(`缺少 ${backend.apiKeyEnv}（backend=${backend.id}）；也可切换到 type: dsh 后端或设置 DEEPSEEK_HARNESS_COMMAND`);
  const baseUrl = (process.env.DEEPSEEK_BASE_URL ?? backend.baseUrl).replace(/\/+$/, "");
  const endpoint = baseUrl.endsWith("/chat/completions") ? baseUrl : `${baseUrl}/chat/completions`;
  const isDeepSeekNative = backend.type === "deepseek-api";
  const tools = isDeepSeekNative && req.jobType !== "repair_diagrams"
    ? [
        ...(req.profile.tools.webSearch.enabled ? [{ type: "deepseek_web_search" }] : []),
        ...(req.profile.tools.readUrl.enabled ? [{ type: "deepseek_read_url" }] : []),
      ]
    : [];
  req.onLog("info", `调用 HTTP 后端 ${backend.id} (${req.profile.model} @ ${endpoint})`);
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: req.profile.model,
      messages: [
        { role: "system", content: req.systemPrompt },
        { role: "user", content: userPrompt },
      ],
      ...(isDeepSeekNative ? { thinking: { type: req.profile.thinking ? "enabled" : "disabled" } } : {}),
      ...(tools.length > 0 ? { tools } : {}),
      stream: false,
    }),
    signal: req.signal,
  });
  const raw = await response.text();
  if (!response.ok) {
    const failure = providerFailure(raw, { status: response.status, header: response.headers.get("retry-after") });
    if (failure) throw failure;
    const error = new Error(`后端 ${backend.id} HTTP ${response.status}: ${raw.slice(0, 1000)}`) as Error & { retryable?: boolean };
    if ([400, 401, 402, 403, 404, 422].includes(response.status)) error.retryable = false;
    throw error;
  }
  const data = JSON.parse(raw) as {
    choices?: Array<{ message?: { content?: unknown } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number; input_tokens?: number; output_tokens?: number };
  };
  const outputText = textFromMessage(data.choices?.[0]?.message?.content);
  if (!outputText.trim()) throw new Error(`后端 ${backend.id} 返回了空内容`);
  return {
    outputText,
    citations: collectCitations(data),
    usage: {
      inputTokens: data.usage?.input_tokens ?? data.usage?.prompt_tokens,
      outputTokens: data.usage?.output_tokens ?? data.usage?.completion_tokens,
      durationMs: 0,
    },
  };
}

async function deepWikiContext(req: HarnessRequest): Promise<{ text: string; citations: HarnessCitation[] }> {
  const server = req.profile.tools.mcpServers.find((s) => s.enabled && s.name === "deepwiki");
  const repos = (req.repos ?? []).map(repoNameFromUrl).filter((x): x is string => Boolean(x)).slice(0, 3);
  if (!server || repos.length === 0) return { text: "", citations: [] };
  const results = await Promise.all(repos.map(async (repo) => {
    try {
      req.onLog("info", `DeepWiki：读取 ${repo} 仓库上下文`);
      const question =
        req.jobType === "generate_article"
          ? `为技术文章「${req.articleTitle ?? repo}」梳理系统整体架构与关键实现。先按子系统列出各组件的用途、典型调用方与输入输出示例、接口与实现或组合关系、目录到运行组件的映射、依赖方向、进程或服务边界、状态与存储及外部依赖。再按场景从真实入口追踪多条独立的跨组件链路，涵盖适用的初始化、请求响应、流式事件、工具回调或失败恢复。逐条列出参与组件、关键函数、调用与返回顺序、跨边界数据和状态变化。指出各组件和子系统的关键设计约束、取舍及验证边界行为的测试，区分文档说明与推断。为主要关系附上源码路径、符号、关键类型/函数签名或 5–20 行的核心源码摘录及文档链接，标明不确定之处。用中文给出可用于绘制 UML 组件图、类图、时序图或状态图并撰写源码级解析的证据要点。`
          : req.userPrompt.slice(0, 2000);
      const text = await callMcpTool(server.url, "ask_wiki_question", { repoName: repo, question }, req.signal);
      if (!text.trim()) return null;
      return {
        chunk: `### ${repo}\n${text}`,
        citation: { label: `DeepWiki: ${repo}`, url: `https://deepwiki.com/${repo}`, source: "deepwiki" } satisfies HarnessCitation,
      };
    } catch (error) {
      if (req.signal.aborted) throw error;
      req.onLog("warn", `DeepWiki ${repo} 上下文获取失败：${(error as Error).message}`);
      return null;
    }
  }));
  const found = results.filter((r): r is NonNullable<typeof r> => r !== null);
  return { text: found.map((r) => r.chunk).join("\n\n"), citations: found.map((r) => r.citation) };
}

export class DeepSeekHarnessAdapter implements HarnessAdapter {
  readonly id = "deepseek-harness";

  async run(req: HarnessRequest): Promise<HarnessResult> {
    const started = Date.now();
    const wiki = await deepWikiContext(req);
    const userPrompt = wiki.text ? `${req.userPrompt}\n\n## DeepWiki 仓库上下文\n${wiki.text}` : req.userPrompt;
    const command = process.env.DEEPSEEK_HARNESS_COMMAND;
    let result: HarnessResult;
    if (command) {
      result = await runHarnessCommand(command, req, {
        jobId: req.jobId,
        jobType: req.jobType,
        profile: req.profile,
        systemPrompt: req.systemPrompt,
        userPrompt,
      });
    } else if (req.profile.backend.type === "dsh") {
      result = await runDshBackend(req.profile.backend, req, userPrompt);
    } else {
      result = await runHttpBackend(req.profile.backend, req, userPrompt);
    }

    const seen = new Set<string>();
    const citations = [...wiki.citations, ...(result.citations ?? [])].filter((c) => {
      const key = `${c.source}:${c.url ?? c.label}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return {
      ...result,
      citations,
      usage: { ...result.usage, durationMs: Date.now() - started },
    };
  }
}
