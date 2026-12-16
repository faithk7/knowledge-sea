import { retryAfterMs } from "./rate-limit";

const cooldowns = new Map<string, number>();

type JsonRpc = { jsonrpc: "2.0"; id?: number; method?: string; params?: unknown; result?: unknown; error?: { message?: string } };

function sseData(text: string): string[] {
  const out: string[] = [];
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (data) out.push(data);
  }
  return out;
}

function parseRpcPayload(text: string, contentType: string, id: number): JsonRpc {
  const candidates = contentType.includes("text/event-stream") ? sseData(text) : text.trim() ? [text] : [];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as JsonRpc;
      if (parsed.id === id) return parsed;
    } catch {
      // SSE 中可能混有服务器日志事件，忽略非 JSON 帧。
    }
  }
  throw new Error(`MCP 响应中没有 id=${id} 的 JSON-RPC 结果`);
}

async function rpc(
  url: string,
  message: JsonRpc,
  signal: AbortSignal,
  sessionId?: string,
): Promise<{ data: JsonRpc | null; sessionId?: string }> {
  signal.throwIfAborted();
  if ((cooldowns.get(url) ?? 0) > Date.now()) throw new Error("MCP 服务限流（429），暂时跳过");
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    },
    body: JSON.stringify(message),
    signal,
  });
  if (response.status === 429) {
    const delay = retryAfterMs(response.headers.get("retry-after")) ?? 30_000;
    cooldowns.set(url, Math.max(cooldowns.get(url) ?? 0, Date.now() + delay));
    await response.body?.cancel();
    throw new Error("MCP 服务限流（429），暂时跳过");
  }
  const text = await response.text();
  if (!response.ok) throw new Error(`MCP HTTP ${response.status}: ${text.slice(0, 300)}`);
  const nextSession = response.headers.get("mcp-session-id") ?? sessionId;
  if (message.id === undefined) return { data: null, sessionId: nextSession };
  const parsed = parseRpcPayload(text, response.headers.get("content-type") ?? "", message.id);
  if (parsed.error) throw new Error(parsed.error.message ?? "MCP JSON-RPC 错误");
  return { data: parsed, sessionId: nextSession };
}

let nextId = 1;

/** 兼容无会话与带 Mcp-Session-Id 的 Streamable HTTP MCP 服务端。 */
export async function callMcpTool(
  url: string,
  tool: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<string> {
  const initId = nextId++;
  const init = await rpc(
    url,
    {
      jsonrpc: "2.0",
      id: initId,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "knowledge-sea", version: "0.1" } },
    },
    signal,
  );
  await rpc(url, { jsonrpc: "2.0", method: "notifications/initialized", params: {} }, signal, init.sessionId);
  const callId = nextId++;
  const { data: result } = await rpc(
    url,
    { jsonrpc: "2.0", id: callId, method: "tools/call", params: { name: tool, arguments: args } },
    signal,
    init.sessionId,
  );
  const value = result?.result as
    | { structuredContent?: { result?: unknown }; content?: Array<{ type?: string; text?: string }>; isError?: boolean }
    | undefined;
  const text = typeof value?.structuredContent?.result === "string"
    ? value.structuredContent.result
    : (value?.content ?? []).map((c) => c.text ?? "").join("\n");
  if (value?.isError) throw new Error(text || `MCP 工具 ${tool} 执行失败`);
  return text;
}

export function repoNameFromUrl(url: string): string | null {
  try {
    const input = url.trim();
    const { protocol, hostname, port, username, password, pathname } = new URL(/^(?:www\.)?github\.com\//i.test(input) ? `https://${input}` : input);
    if ((protocol !== "https:" && protocol !== "http:") || (hostname !== "github.com" && hostname !== "www.github.com") || port || username || password) return null;
    const match = /^\/([a-z\d-]{1,39})\/([a-z\d_.-]{1,104})(?:\/|$)/i.exec(pathname);
    if (!match) return null;
    const repo = match[2]!.replace(/\.git$/i, "");
    return repo && repo.length <= 100 ? `${match[1]}/${repo}`.toLowerCase() : null;
  } catch {
    return null;
  }
}
