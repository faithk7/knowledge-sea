import { spawn } from "node:child_process";
import { callMcpTool, repoNameFromUrl } from "./mcp";
import type { HarnessAdapter, HarnessCitation, HarnessRequest, HarnessResult } from "./types";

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

async function runHarnessCommand(command: string, req: HarnessRequest, input: unknown): Promise<HarnessResult> {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, { shell: true, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let forceKill: NodeJS.Timeout | undefined;
    const abort = () => {
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGTERM");
        else child.kill("SIGTERM");
      } catch {}
      forceKill = setTimeout(() => {
        try {
          if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {}
      }, 5000);
    };
    req.signal.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(forceKill);
      req.signal.removeEventListener("abort", abort);
      if (req.signal.aborted) return reject(new Error("任务已取消或超时"));
      if (code !== 0) return reject(new Error(`Harness 命令退出码 ${code}: ${stderr.slice(-1000)}`));
      try {
        const parsed = JSON.parse(stdout) as { outputText?: string; output_text?: string; citations?: HarnessCitation[] };
        resolve({ outputText: parsed.outputText ?? parsed.output_text ?? stdout, citations: parsed.citations ?? [] });
      } catch {
        resolve({ outputText: stdout, citations: [] });
      }
    });
    child.stdin.end(JSON.stringify(input));
  });
}

async function deepWikiContext(req: HarnessRequest): Promise<{ text: string; citations: HarnessCitation[] }> {
  const server = req.profile.tools.mcpServers.find((s) => s.enabled && s.name === "deepwiki");
  const repos = (req.repos ?? []).map(repoNameFromUrl).filter((x): x is string => Boolean(x)).slice(0, 3);
  if (!server || repos.length === 0) return { text: "", citations: [] };
  const chunks: string[] = [];
  const citations: HarnessCitation[] = [];
  for (const repo of repos) {
    try {
      req.onLog("info", `DeepWiki：读取 ${repo} 仓库上下文`);
      const question =
        req.jobType === "answer_question"
          ? req.userPrompt.slice(0, 2000)
          : "请总结这个仓库的架构、关键概念、使用方式与常见陷阱，用中文要点回答。";
      const text = await callMcpTool(server.url, "ask_wiki_question", { repoName: repo, question }, req.signal);
      chunks.push(`### ${repo}\n${text}`);
      citations.push({ label: `DeepWiki: ${repo}`, url: `https://deepwiki.com/${repo}`, source: "deepwiki" });
    } catch (error) {
      req.onLog("warn", `DeepWiki ${repo} 上下文获取失败：${(error as Error).message}`);
    }
  }
  return { text: chunks.join("\n\n"), citations };
}

export class DeepSeekHarnessAdapter implements HarnessAdapter {
  readonly id = "deepseek-harness";

  async run(req: HarnessRequest): Promise<HarnessResult> {
    const started = Date.now();
    const wiki = await deepWikiContext(req);
    const userPrompt = wiki.text ? `${req.userPrompt}\n\n## DeepWiki 仓库上下文\n${wiki.text}` : req.userPrompt;
    const input = {
      jobId: req.jobId,
      jobType: req.jobType,
      profile: req.profile,
      systemPrompt: req.systemPrompt,
      userPrompt,
    };
    const command = process.env.DEEPSEEK_HARNESS_COMMAND;
    if (command) {
      const result = await runHarnessCommand(command, req, input);
      return { ...result, citations: [...wiki.citations, ...(result.citations ?? [])], usage: { ...result.usage, durationMs: Date.now() - started } };
    }

    const key = process.env.DEEPSEEK_API_KEY;
    if (!key) throw new Error("缺少 DEEPSEEK_API_KEY；或设置 DEEPSEEK_HARNESS_COMMAND 使用本机 Harness CLI");
    const tools = [
      ...(req.profile.tools.webSearch.enabled ? [{ type: "deepseek_web_search" }] : []),
      ...(req.profile.tools.readUrl.enabled ? [{ type: "deepseek_read_url" }] : []),
    ];
    req.onLog("info", `调用 DeepSeek ${req.profile.model}`);
    const baseUrl = (process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com").replace(/\/+$/, "");
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: req.profile.model,
        messages: [
          { role: "system", content: req.systemPrompt },
          { role: "user", content: userPrompt },
        ],
        thinking: { type: req.profile.thinking ? "enabled" : "disabled" },
        ...(tools.length > 0 ? { tools } : {}),
        stream: false,
      }),
      signal: req.signal,
    });
    const raw = await response.text();
    if (!response.ok) {
      const error = new Error(`DeepSeek HTTP ${response.status}: ${raw.slice(0, 1000)}`) as Error & { retryable?: boolean };
      if ([400, 401, 402, 403, 404, 422].includes(response.status)) error.retryable = false;
      throw error;
    }
    const data = JSON.parse(raw) as {
      choices?: Array<{ message?: { content?: unknown } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; input_tokens?: number; output_tokens?: number };
    };
    const outputText = textFromMessage(data.choices?.[0]?.message?.content);
    if (!outputText.trim()) throw new Error("DeepSeek 返回了空内容");
    const seen = new Set<string>();
    const citations = [...wiki.citations, ...collectCitations(data)].filter((c) => {
      const key = `${c.source}:${c.url ?? c.label}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return {
      outputText,
      citations,
      usage: {
        inputTokens: data.usage?.input_tokens ?? data.usage?.prompt_tokens,
        outputTokens: data.usage?.output_tokens ?? data.usage?.completion_tokens,
        durationMs: Date.now() - started,
      },
    };
  }
}
