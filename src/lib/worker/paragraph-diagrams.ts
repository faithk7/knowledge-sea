import { readFileSync } from "node:fs";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { z } from "zod";
import { normalizeBlockText, textOf } from "../content/blocks";
import { isMechanismDiagram } from "../content/markdown";
import { prepareMermaid } from "../content/mermaid";
import type { HarnessAdapter, HarnessRequest } from "../harness/types";

type Gap = { line: number; section: string; text: string };

export function paragraphGaps(body: string): Gap[] {
  const nodes = unified().use(remarkParse).use(remarkGfm).parse(body).children;
  const gaps: Gap[] = [];
  let section = "";
  let references = 0;
  let first = false;
  let shortSlots = 0;
  const diagram = (i: number) => {
    const n = nodes[i];
    return n?.type === "code" && n.lang === "mermaid" &&
      /^(flowchart\s|sequenceDiagram|classDiagram|stateDiagram-v2|erDiagram)/.test(n.value.trim()) && isMechanismDiagram(n);
  };
  for (const [i, node] of nodes.entries()) {
    if (node.type === "heading") {
      if (references && node.depth > references) continue;
      section = normalizeBlockText(textOf(node));
      references = /^(参考来源|参考资料|参考文献|延伸阅读|references|sources)$/i.test(section) ? node.depth : 0;
      first = true;
      shortSlots = 0;
      continue;
    }
    if (references) continue;
    if (diagram(i)) {
      shortSlots = 2;
      first = false;
      continue;
    }
    const prev = nodes[i - 1];
    if (node.type === "table" && prev?.type === "code" && prev.value.trimStart().startsWith("stateDiagram-v2") && shortSlots === 2) continue;
    if (node.type !== "paragraph") {
      shortSlots = 0;
      continue;
    }
    const text = normalizeBlockText(textOf(node));
    const long = [...text.replace(/\s/g, "")].length >= 150;
    const mechanism = first && /^(机制[^:]*:|mechanism[^:]*:|系统架构|核心运行链路|失败恢复|状态机)/i.test(section);
    first = false;
    const covered = shortSlots === 2 || (!long && shortSlots === 1);
    shortSlots = !long && shortSlots === 2 ? 1 : 0;
    if (!text || covered) continue;
    const steps = /先.{1,80}(?:再|然后|随后)|->|→|依赖于|状态转换|状态迁移|失败后.{0,20}(重试|恢复|回滚)|超时后|调用.{1,40}返回|first .{1,80}then |on failure|state transition/i.test(text);
    if (!long && !steps && diagram(i + 1)) continue;
    if (/^(导语|引言|前言|序言|introduction)$/i.test(section) && !/流程|状态|调用|依赖|重试/.test(text)) continue;
    if (/取舍|对比|权衡|trade.?off/i.test(section + text) && (prev?.type === "table" || nodes[i + 1]?.type === "table")) continue;
    if (long || mechanism || steps) {
      gaps.push({ line: node.position!.start.line, section, text });
    }
  }
  return gaps;
}

const label = z.string().trim().min(1).max(12).regex(/^[\p{L}\p{N} ._-]+$/u);
const spec = z.object({
  line: z.number().int().positive(),
  title: z.string().trim().min(1).max(80).regex(/^[\p{L}\p{N}\p{P} ]+$/u),
  kind: z.enum(["sequence", "state", "class", "activity"]),
  nodes: z.array(label).min(2).max(8),
  edges: z.array(z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative(), label])).min(1).max(16),
});

// Only KS emits fences and Mermaid syntax. Model output supplies labels and indexed edges.
export function renderDiagram(input: unknown) {
  const parsed = spec.safeParse(input);
  if (!parsed.success) return;
  const { line, kind, title, nodes, edges } = parsed.data;
  const linked = new Set(edges.flatMap(([a, b]) => [a, b]));
  if (new Set(nodes).size !== nodes.length || linked.size !== nodes.length || nodes.some((_, i) => !linked.has(i))) return;
  const header = { sequence: "sequenceDiagram", state: "stateDiagram-v2", class: "classDiagram", activity: "flowchart TD" };
  const lines = [header[kind], "  accTitle: " + title];
  nodes.forEach((name, i) => {
    lines.push("  " + {
      sequence: `participant N${i} as ${name}`,
      state: `state "${name}" as N${i}`,
      class: `class N${i}["${name}"]`,
      activity: `N${i}["${name}"]`,
    }[kind]);
  });
  for (const [a, b, action] of edges) {
    const arrow = { sequence: "->>", class: "..>", state: "-->", activity: "-->" }[kind];
    lines.push(kind === "activity" ? `  N${a} -->|${action}| N${b}` : `  N${a} ${arrow} N${b} : ${action}`);
  }
  const source = lines.join("\n");
  if (prepareMermaid(source)) return { line, source };
}

const MAX_DIAGRAM_BATCH_SIZE = 4;

function isMaxTokensError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /输出\s*token\s*上限|max[_ -]?tokens/i.test(message);
}

/** Extract diagram spec JSON objects, tolerating fences, surrounding prose, and truncated arrays. */
export function extractDiagramSpecs(raw: string): unknown[] {
  const trimmed = raw.trim();
  const stripped = trimmed
    .replace(/^```(?:json)?\s*\n?/i, "")
    .replace(/\n?```$/i, "")
    .trim();
  try {
    const parsed = JSON.parse(stripped);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    // Fall through to object-level salvage for prose-wrapped or truncated JSON.
  }
  const items: unknown[] = [];
  let inString = false;
  let escape = false;
  let depth = 0;
  let objStart = -1;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i]!;
    if (inString) {
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === "\"") {
        inString = false;
      }
      continue;
    }
    if (ch === "\"") {
      inString = true;
    } else if (ch === "{") {
      if (depth === 0) objStart = i;
      depth += 1;
    } else if (ch === "}") {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && objStart >= 0) {
          try {
            const parsed = JSON.parse(stripped.slice(objStart, i + 1));
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              items.push(parsed);
            }
          } catch {
            // Skip malformed object fragment.
          }
          objStart = -1;
        }
      }
    }
  }
  return items;
}

function updateRepairCheckpointMarkdown(source: string, markdown: string): string {
  try {
    const parsed = JSON.parse(source);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return JSON.stringify({ ...parsed, markdown });
    }
  } catch {
    // Keep original source string when not JSON.
  }
  return source;
}

function applyBatchReplies(
  replies: unknown[],
  batchLines: Set<number>,
  wanted: Set<number>,
  seen: Set<string>,
  existingBody: string,
  lines: string[],
): number {
  let inserted = 0;
  for (const item of replies) {
    const chart = renderDiagram(item);
    if (!chart) continue;
    if (!batchLines.has(chart.line) || !wanted.has(chart.line)) continue;
    if (chart.line < 1 || chart.line > lines.length) continue;
    const key = chart.source.split("\n").slice(2).join("\n");
    if (seen.has(key) || existingBody.includes(key)) continue;
    wanted.delete(chart.line);
    seen.add(key);
    lines[chart.line - 1] = "```mermaid\n" + chart.source + "\n```\n\n" + lines[chart.line - 1];
    inserted += 1;
  }
  return inserted;
}

export async function illustrateParagraphs(adapter: HarnessAdapter, request: HarnessRequest, markdown: string, previous?: string, source?: string) {
  const boundary = markdown.indexOf("\n---\n");
  if (boundary < 0) throw Object.assign(new Error("缺少正文边界"), { retryable: false });
  const start = boundary + 5;
  const header = markdown.slice(0, start);
  let body = markdown.slice(start);
  const original = previous ? paragraphGaps(previous) : [];
  const missing = () => {
    const unchanged = original.slice();
    return paragraphGaps(body).filter(gap => {
      const i = unchanged.findIndex(old => old.section === gap.section && old.text === gap.text);
      if (i < 0) return true;
      unchanged.splice(i, 1);
      return false;
    });
  };
  let gaps = missing();
  if (!gaps.length) return markdown;
  let currentSource = source;
  if (currentSource && request.draftStore?.fingerprint) {
    request.draftStore.queue.saveRepairSource(request.jobId, request.draftStore.owner, request.draftStore.fingerprint, currentSource);
  }
  const repairPrompt = readFileSync(new URL("../../../config/prompts/paragraph-diagrams.md", import.meta.url), "utf8");
  const seen = new Set<string>();
  for (let pass = 1; gaps.length && pass <= 2; pass++) {
    request.signal.throwIfAborted();
    const lines = body.split("\n");
    const wanted = new Set(gaps.map(g => g.line));
    const pending: Gap[][] = [];
    for (let i = 0; i < gaps.length; i += MAX_DIAGRAM_BATCH_SIZE) {
      pending.push(gaps.slice(i, i + MAX_DIAGRAM_BATCH_SIZE));
    }
    const initialBatches = pending.length;
    request.onLog(
      "info",
      initialBatches > 1
        ? `第 ${pass} 轮补图，${gaps.length} 个段落缺少图解（分 ${initialBatches} 批）`
        : `第 ${pass} 轮补图，${gaps.length} 个段落缺少图解`,
    );
    let batchIndex = 0;
    while (pending.length > 0) {
      request.signal.throwIfAborted();
      const batch = pending.shift()!;
      batchIndex += 1;
      if (initialBatches > 1) {
        request.onLog("info", `补图批次 ${batchIndex}（${batch.length} 个段落）`);
      }
      const batchLines = new Set(batch.map(g => g.line));
      const batchReq: HarnessRequest = {
        ...request,
        profile: { ...request.profile },
        jobType: "repair_diagrams",
        repos: [],
        draftStore: undefined,
        systemPrompt: repairPrompt,
        userPrompt: JSON.stringify(batch),
      };
      let outputText = "";
      let truncated = false;
      try {
        const result = await adapter.run(batchReq);
        outputText = result.outputText;
        truncated = Boolean(result.truncated);
      } catch (err) {
        if (isMaxTokensError(err)) {
          truncated = true;
        } else {
          throw err;
        }
      }
      request.signal.throwIfAborted();
      const inserted = applyBatchReplies(extractDiagramSpecs(outputText), batchLines, wanted, seen, body, lines);
      if (inserted > 0 && currentSource && request.draftStore?.fingerprint) {
        currentSource = updateRepairCheckpointMarkdown(currentSource, header + lines.join("\n"));
        request.draftStore.queue.saveRepairSource(request.jobId, request.draftStore.owner, request.draftStore.fingerprint, currentSource);
      }
      if (truncated) {
        const remaining = batch.filter(g => wanted.has(g.line));
        if (remaining.length > 1) {
          const mid = Math.floor(remaining.length / 2);
          const left = remaining.slice(0, mid);
          const right = remaining.slice(mid);
          request.onLog("warn", `补图批次达到输出上限，拆分为 ${left.length} + ${right.length} 个段落继续（保持高思考）`);
          pending.unshift(right);
          pending.unshift(left);
        } else if (remaining.length === 1 && batchReq.profile.thinking) {
          request.onLog("warn", "单段补图达到输出上限，改用关闭思考重试该段落");
          const fallbackReq: HarnessRequest = {
            ...batchReq,
            profile: { ...batchReq.profile, thinking: false },
            userPrompt: JSON.stringify(remaining),
          };
          try {
            const fallbackResult = await adapter.run(fallbackReq);
            request.signal.throwIfAborted();
            const fallbackLines = new Set(remaining.map(g => g.line));
            const fallbackInserted = applyBatchReplies(
              extractDiagramSpecs(fallbackResult.outputText),
              fallbackLines,
              wanted,
              seen,
              body,
              lines,
            );
            if (fallbackInserted > 0 && currentSource && request.draftStore?.fingerprint) {
              currentSource = updateRepairCheckpointMarkdown(currentSource, header + lines.join("\n"));
              request.draftStore.queue.saveRepairSource(request.jobId, request.draftStore.owner, request.draftStore.fingerprint, currentSource);
            }
          } catch (err) {
            if (!isMaxTokensError(err)) throw err;
          }
        }
      }
    }
    body = lines.join("\n");
    gaps = missing();
  }
  if (gaps.length) {
    if (request.draftStore) request.draftStore.queue.clearRepairSource(request.jobId, request.draftStore.owner);
    throw Object.assign(new Error(`补图后正文第 ${gaps.map(g => g.line).join("、")} 行仍缺少图解，未发布`), { retryable: false });
  }
  return header + body;
}
