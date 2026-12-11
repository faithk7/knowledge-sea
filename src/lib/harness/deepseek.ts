import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { stringify as stringifyYaml } from "yaml";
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
  options: { cwd?: string; signal: AbortSignal; stdinText: string; onStdoutLine?: (line: string) => void },
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  options.signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const detached = process.platform !== "win32";
    const child = args
      ? spawn(command, args, { cwd: options.cwd, detached, stdio: ["pipe", "pipe", "pipe"] })
      : spawn(command, { cwd: options.cwd, shell: true, detached, stdio: ["pipe", "pipe", "pipe"] });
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
  if (code !== 0) throw new Error(`Harness 命令退出码 ${code}: ${stderr.slice(-1000)}`);
  try {
    const parsed = JSON.parse(stdout) as { outputText?: string; output_text?: string; citations?: HarnessCitation[] };
    return { outputText: parsed.outputText ?? parsed.output_text ?? stdout, citations: parsed.citations ?? [] };
  } catch {
    return { outputText: stdout, citations: [] };
  }
}

export function buildDshPatchYaml(
  backend: Extract<HarnessBackend, { type: "dsh" }>,
  model: string,
  thinking: boolean,
  jobType?: HarnessRequest["jobType"],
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
            ...(reasoning !== "off" ? { reasoning } : {}),
            models: [
              {
                id: model,
                name: model,
                contextWindow: 512000,
                maxTokens: 32768,
                input: ["text", "image"],
                reasoningEfforts: { off: null, high: "high", max: "max" },
              },
            ],
          },
        },
      },
    },
  );
  if (jobType === "generate_article" || jobType === "rewrite_article") {
    entries.push(
      {
        id: "skill-filesystem",
        config: { includeDefaultRoots: false, customSkillDirs: [join(process.cwd(), "config", "dsh-skills")] },
      },
      { id: "subagent", config: { maxDepth: 1, maxActiveSubagents: 3 } },
      { id: "workflow-ptc", config: { maxConcurrentAgents: 3, maxTotalAgents: 8 } },
      { id: "tool-workflow", config: { enableRunInBackground: false } },
    );
  } else if (jobType === "answer_question") {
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

  parseLine(line: string): Array<[DshLogLevel, string]> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return [];
    }
    if (!isRecord(parsed)) return [];
    const event = parsed as DshEvent;
    const logs: Array<[DshLogLevel, string]> = [];
    switch (event.type) {
      case "session":
        logs.push(["info", "DSH：会话已启动"]);
        break;
      case "status":
        if (event.phase === "step_start" && Number.isSafeInteger(event.step)) logs.push(["info", `DSH：开始分析步骤 ${event.step}`]);
        break;
      case "tool_call": {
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
        if (typeof event.text === "string" && event.text.startsWith("研究进度：")) {
          logs.push(["info", Array.from(event.text.split(/\r?\n/, 1)[0]!).slice(0, 240).join("")]);
        }
        break;
      case "final":
        if (typeof event.text === "string") this.outputText = event.text.trim();
        break;
    }
    return logs;
  }
}

async function runDshBackend(
  backend: Extract<HarnessBackend, { type: "dsh" }>,
  req: HarnessRequest,
  userPrompt: string,
): Promise<HarnessResult> {
  const patchFile = join(tmpdir(), `ks-dsh-patch-${req.jobId}-${randomUUID()}.yml`);
  writeFileSync(patchFile, buildDshPatchYaml(backend, req.profile.model, req.profile.thinking, req.jobType), "utf8");
  const args = ["--profile", backend.dshProfile, "--patch", patchFile];
  if (backend.patchPath) args.push("--patch", backend.patchPath);
  if (backend.permissionMode) args.push("--permission-mode", backend.permissionMode);
  args.push("--approval-policy", backend.approvalPolicy, "--json", "-");

  const combinedPrompt = [
    req.systemPrompt.trim(),
    "---",
    userPrompt.trim(),
    "---",
    "需要调用研究工具时，可以先用一行以「研究进度：」开头的说明，概述正在核对的内容或已确认的事实。",
    "请直接输出最终结果正文，不要附加过程性寒暄或解释。",
  ].join("\n\n");

  req.onLog("info", `调用 DeepSeek Harness (${backend.binary} --profile ${backend.dshProfile}, provider=${backend.provider}, model=${req.profile.model})`);
  try {
    const parser = new DshEventParser();
    const { stderr, code } = await spawnWithAbort(backend.binary, args, {
      cwd: req.workingDir ?? process.cwd(),
      signal: req.signal,
      stdinText: combinedPrompt,
      onStdoutLine(line) {
        for (const [level, message] of parser.parseLine(line)) req.onLog(level, message);
      },
    });
    if (code !== 0) {
      const detail = stderr.trim().slice(-1500);
      const error = new Error(`dsh 退出码 ${code}: ${detail}`) as Error & { retryable?: boolean };
      if (/401|402|403|insufficient_balance|invalid_api_key|model_not_found/i.test(detail)) error.retryable = false;
      throw error;
    }
    if (!parser.outputText) throw new Error(`dsh 返回了空内容${stderr ? `：${stderr.slice(-500)}` : ""}`);
    req.onLog("info", "DSH：已收到最终结果");
    return { outputText: parser.outputText, citations: [] };
  } finally {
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
  const tools = isDeepSeekNative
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
          ? `为技术文章「${req.articleTitle ?? repo}」梳理系统整体架构与关键实现。先给出组件职责、目录到运行组件的映射、依赖方向、进程或服务边界、状态与存储及外部依赖。再按场景从真实入口追踪多条独立的跨组件链路，涵盖适用的初始化、请求响应、流式事件、工具回调或失败恢复。逐条列出参与组件、关键函数、调用与返回顺序、跨边界数据和状态变化。指出关键机制所用的协议或数据结构及有证据的设计取舍。为主要关系附上源码路径、符号、关键类型/函数签名或 5–20 行的核心源码摘录及文档链接，标明不确定之处。用中文给出可用于绘制架构图、时序图或状态图并撰写源码级解析的证据要点。`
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
