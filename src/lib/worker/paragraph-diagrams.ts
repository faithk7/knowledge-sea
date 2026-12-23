import { readFileSync } from "node:fs";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { z } from "zod";
import { normalizeBlockText, textOf } from "../content/blocks";
import { isMechanismDiagram } from "../content/markdown";
import { validateMermaid } from "../content/mermaid";
import type { HarnessAdapter, HarnessRequest } from "../harness/types";

type Gap = { line: number; section: string; text: string; previousError?: string };

const GUIDEPOST_LEAD =
  /(?:^|[。！？；][ \t]*)(?:读图(?:时|目标|提示|顺序)?|下面(?:按|沿|用|四个|四项|三个|三项|几项|几个)?|下文(?:用|按|从|先)?|以下(?:几|三|四|五)?节|这一节|本节|每个(?:组件|机制|模块|子系统|环节)先|每条链路先|每项先|先按.{0,12}(?:分组|展开))/i;
const GUIDEPOST_META =
  /(?:展开|拆解|拆开|读图|配图|放图|给.{0,6}图|用图解释|源码(?:证据|路径)|小节|章节|边界说明|设计与实践|小结|迁移的决策|结构—组件|职责和边界|看成同步|先看.{0,20}再看|先判断什么值得保留|贯穿用例)/;
const CODE_CALL = /[A-Za-z_][A-Za-z0-9_.]*\(/;

function isGuidepost(text: string): boolean {
  return !CODE_CALL.test(text) && GUIDEPOST_LEAD.test(text) && GUIDEPOST_META.test(text);
}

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
    const guidepost = !long && isGuidepost(text);
    const mechanism = first && /^(机制[^:]*:|mechanism[^:]*:|系统架构|核心运行链路|失败恢复|状态机)/i.test(section) && !guidepost;
    first = false;
    const covered = shortSlots === 2 || (!long && shortSlots === 1);
    shortSlots = !long && shortSlots === 2 ? 1 : 0;
    if (!text || covered) continue;
    const steps = /先.{1,80}(?:再|然后|随后)|->|→|依赖于|状态转换|状态迁移|失败后.{0,20}(重试|恢复|回滚)|超时后|调用.{1,40}返回|first .{1,80}then |on failure|state transition/i.test(text);
    if (!long && (!steps || guidepost) && diagram(i + 1)) continue;
    if (guidepost) continue;
    if (/^(导语|引言|前言|序言|introduction)$/i.test(section) && !/流程|状态|调用|依赖|重试/.test(text)) continue;
    if (/取舍|对比|权衡|trade.?off/i.test(section + text) && (prev?.type === "table" || nodes[i + 1]?.type === "table")) continue;
    if (long || mechanism || steps) {
      gaps.push({ line: node.position!.start.line, section, text });
    }
  }
  return gaps;
}

const MAX_LABEL_UTF16 = 20;
const MAX_TITLE_UTF16 = 80;
const LABEL_RE = /^[\p{L}\p{N} ._,\-/:：()+（）—–、]+$/u;
const TITLE_RE = /^[\p{L}\p{N}\p{P}\p{S} ]+$/u;
const TITLE_FORBIDDEN = /[\r\n`"<>#;]/;

export const diagramSpecSchema = z.object({
  line: z.number().int().positive(),
  title: z.string(),
  kind: z.string(),
  nodes: z.array(z.string()),
  edges: z.array(z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative(), z.string()])),
});

function checkLabel(raw: string, role: string): { ok: true; value: string } | { ok: false; reason: string } {
  const s = raw.trim();
  if (!s) return { ok: false, reason: `label_empty: ${role}不能为空` };
  if (s.length > MAX_LABEL_UTF16) return { ok: false, reason: `label_too_long: ${role}「${s}」长度 ${s.length} 超过 ${MAX_LABEL_UTF16} 字` };
  if (!LABEL_RE.test(s)) {
    return { ok: false, reason: `label_bad_char: ${role}「${s}」含不允许的字符（禁止换行/引号/尖括号/方括号/花括号/反引号/分号/井号/竖线）` };
  }
  return { ok: true, value: s };
}

function checkTitle(raw: string): { ok: true; value: string } | { ok: false; reason: string } {
  const s = raw.trim();
  if (!s) return { ok: false, reason: "title_empty: 标题不能为空" };
  if (s.length > MAX_TITLE_UTF16) return { ok: false, reason: `title_too_long: 标题长度 ${s.length} 超过 ${MAX_TITLE_UTF16} 字` };
  if (TITLE_FORBIDDEN.test(s) || !TITLE_RE.test(s)) {
    return { ok: false, reason: `title_bad_char: 标题「${s}」含不允许的字符` };
  }
  return { ok: true, value: s };
}

export function renderDiagramDetailed(input: unknown): { ok: true; line: number; source: string } | { ok: false; line?: number; reason: string } {
  const rawLine =
    input && typeof input === "object" && !Array.isArray(input) && typeof (input as { line?: unknown }).line === "number" &&
    Number.isInteger((input as { line: number }).line) && (input as { line: number }).line > 0
      ? (input as { line: number }).line
      : undefined;
  const parsed = diagramSpecSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, line: rawLine, reason: `spec_invalid: ${parsed.error.issues.map((i) => `${i.path.join(".") || "spec"} ${i.message}`).join(", ")}` };
  }
  const { line, kind, title: rawTitle, nodes: rawNodes, edges } = parsed.data;
  const titleCheck = checkTitle(rawTitle);
  if (!titleCheck.ok) return { ok: false, line, reason: titleCheck.reason };
  if (rawNodes.length < 2 || rawNodes.length > 8) {
    return { ok: false, line, reason: `node_count: 节点数 ${rawNodes.length} 须在 2–8 之间` };
  }
  if (edges.length < 1 || edges.length > 16) {
    return { ok: false, line, reason: `edge_count: 连线数 ${edges.length} 须在 1–16 之间` };
  }
  const headers: Record<string, string> = {
    sequence: "sequenceDiagram",
    state: "stateDiagram-v2",
    class: "classDiagram",
    activity: "flowchart TD",
  };
  const header = headers[kind];
  if (!header) {
    return { ok: false, line, reason: `invalid_kind: 不支持的图类型「${kind}」，须为 sequence/class/state/activity` };
  }
  const lines = [header, `  accTitle: ${titleCheck.value}`];
  const names = new Set<string>();
  for (const [i, rawName] of rawNodes.entries()) {
    const check = checkLabel(rawName, `节点[${i}]`);
    if (!check.ok) return { ok: false, line, reason: check.reason };
    if (names.has(check.value)) {
      return { ok: false, line, reason: `duplicate_node: 节点「${check.value}」重复` };
    }
    names.add(check.value);
    const decl: Record<string, string> = {
      sequence: `participant N${i} as "${check.value}"`,
      state: `state "${check.value}" as N${i}`,
      class: `class N${i}["${check.value}"]`,
      activity: `N${i}["${check.value}"]`,
    };
    lines.push(`  ${decl[kind]}`);
  }
  const linked = new Set<number>();
  const arrows: Record<string, string> = { sequence: "->>", class: "..>", state: "-->", activity: "-->" };
  for (const [idx, [a, b, rawAction]] of edges.entries()) {
    const check = checkLabel(rawAction, `动作[${idx}]`);
    if (!check.ok) return { ok: false, line, reason: check.reason };
    if (a >= names.size || b >= names.size) {
      return { ok: false, line, reason: `edge_oob: 连线[${idx}] 下标 (${a}, ${b}) 超出节点范围 0..${names.size - 1}` };
    }
    linked.add(a);
    linked.add(b);
    lines.push(kind === "activity" ? `  N${a} -->|"${check.value}"| N${b}` : `  N${a} ${arrows[kind]} N${b} : ${check.value}`);
  }
  if (linked.size !== names.size) {
    const unlinked = rawNodes.map((_, i) => i).filter((i) => !linked.has(i));
    return { ok: false, line, reason: `disconnected_node: 存在未连线节点下标 ${unlinked.join(",")}` };
  }
  const validated = validateMermaid(lines.join("\n"));
  if (!validated.ok) return { ok: false, line, reason: `mermaid_invalid: ${validated.reason}` };
  return { ok: true, line, source: validated.source };
}

// Only KS emits fences and Mermaid syntax. Model output supplies labels and indexed edges.
export function renderDiagram(input: unknown) {
  const result = renderDiagramDetailed(input);
  return result.ok ? { line: result.line, source: result.source } : undefined;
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

export function updateRepairCheckpointMarkdown(source: string, markdown: string): string {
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

type BatchOutcome = {
  inserted: number;
  skipped: Map<number, string>;
  rejections: Map<number, string>;
  generalErrors: string[];
};

function applyBatchReplies(
  replies: unknown[],
  batchLines: Set<number>,
  wanted: Set<number>,
  seen: Set<string>,
  existingBody: string,
  lines: string[],
): BatchOutcome {
  const outcome: BatchOutcome = {
    inserted: 0,
    skipped: new Map(),
    rejections: new Map(),
    generalErrors: [],
  };
  for (const item of replies) {
    const obj = item && typeof item === "object" && !Array.isArray(item) ? (item as Record<string, unknown>) : undefined;
    const itemLine = obj && typeof obj.line === "number" && Number.isInteger(obj.line) && obj.line > 0 ? obj.line : undefined;
    if (obj?.skip === true) {
      if (itemLine && batchLines.has(itemLine) && wanted.has(itemLine)) {
        const reason = typeof obj.reason === "string" && obj.reason.trim() ? obj.reason.trim() : "无足够可图解技术关系";
        wanted.delete(itemLine);
        outcome.skipped.set(itemLine, reason);
      }
      continue;
    }
    const result = renderDiagramDetailed(item);
    if (!result.ok) {
      if (result.line && batchLines.has(result.line) && wanted.has(result.line)) {
        outcome.rejections.set(result.line, result.reason);
      } else if (!result.line) {
        outcome.generalErrors.push(result.reason);
      }
      continue;
    }
    if (!batchLines.has(result.line) || !wanted.has(result.line)) continue;
    if (result.line < 1 || result.line > lines.length) {
      outcome.rejections.set(result.line, `line_out_of_range: 第 ${result.line} 行超出正文`);
      continue;
    }
    const key = result.source.split("\n").slice(2).join("\n");
    if (seen.has(key) || existingBody.includes(key)) {
      outcome.rejections.set(result.line, "duplicate_diagram: 与已有图解重复");
      continue;
    }
    wanted.delete(result.line);
    outcome.rejections.delete(result.line);
    seen.add(key);
    lines[result.line - 1] = "```mermaid\n" + result.source + "\n```\n\n" + lines[result.line - 1];
    outcome.inserted += 1;
  }
  return outcome;
}

function logBatchOutcome(
  onLog: HarnessRequest["onLog"],
  batch: Gap[],
  wanted: Set<number>,
  outcome: BatchOutcome,
  errorsByKey: Map<string, string>,
  skippedKeys: Set<string>,
) {
  const skipNotes: string[] = [];
  const failNotes: string[] = [];
  for (const gap of batch) {
    const key = `${gap.section}\0${gap.text}`;
    const skipReason = outcome.skipped.get(gap.line);
    if (skipReason) {
      skippedKeys.add(key);
      skipNotes.push(`第 ${gap.line} 行（${skipReason}）`);
    } else if (wanted.has(gap.line)) {
      const reason = outcome.rejections.get(gap.line) ?? "model_omitted: 模型未返回该行图解";
      errorsByKey.set(key, reason);
      failNotes.push(`第 ${gap.line} 行：${reason}`);
    }
  }
  if (skipNotes.length) {
    onLog("info", `补图显式跳过：${skipNotes.join("；")}`);
  }
  if (failNotes.length || outcome.generalErrors.length) {
    onLog("warn", `补图未通过：${[...failNotes, ...outcome.generalErrors].join("；")}`);
  }
}

export async function illustrateParagraphs(adapter: HarnessAdapter, request: HarnessRequest, markdown: string, previous?: string, source?: string) {
  const boundary = markdown.indexOf("\n---\n");
  if (boundary < 0) throw Object.assign(new Error("缺少正文边界"), { retryable: false });
  const start = boundary + 5;
  const header = markdown.slice(0, start);
  let body = markdown.slice(start);
  const original = previous ? paragraphGaps(previous) : [];
  const skippedKeys = new Set<string>();
  const errorsByKey = new Map<string, string>();
  const missing = () => {
    const unchanged = original.slice();
    return paragraphGaps(body)
      .filter(gap => {
        const i = unchanged.findIndex(old => old.section === gap.section && old.text === gap.text);
        if (i >= 0) {
          unchanged.splice(i, 1);
          return false;
        }
        return !skippedKeys.has(`${gap.section}\0${gap.text}`);
      })
      .map(gap => {
        const previousError = errorsByKey.get(`${gap.section}\0${gap.text}`);
        return previousError ? { ...gap, previousError } : gap;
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
      const outcome = applyBatchReplies(extractDiagramSpecs(outputText), batchLines, wanted, seen, body, lines);
      if (outcome.inserted > 0 && currentSource && request.draftStore?.fingerprint) {
        currentSource = updateRepairCheckpointMarkdown(currentSource, header + lines.join("\n"));
        request.draftStore.queue.saveRepairSource(request.jobId, request.draftStore.owner, request.draftStore.fingerprint, currentSource);
      }
      const remaining = batch.filter(g => wanted.has(g.line));
      if (truncated && remaining.length > 0) {
        if (remaining.length > 1) {
          const mid = Math.floor(remaining.length / 2);
          const left = remaining.slice(0, mid);
          const right = remaining.slice(mid);
          request.onLog("warn", `补图批次达到输出上限，拆分为 ${left.length} + ${right.length} 个段落继续（保持高思考）`);
          pending.unshift(right);
          pending.unshift(left);
          continue;
        } else if (batchReq.profile.thinking) {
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
            const fallbackOutcome = applyBatchReplies(
              extractDiagramSpecs(fallbackResult.outputText),
              fallbackLines,
              wanted,
              seen,
              body,
              lines,
            );
            if (fallbackOutcome.inserted > 0 && currentSource && request.draftStore?.fingerprint) {
              currentSource = updateRepairCheckpointMarkdown(currentSource, header + lines.join("\n"));
              request.draftStore.queue.saveRepairSource(request.jobId, request.draftStore.owner, request.draftStore.fingerprint, currentSource);
            }
            logBatchOutcome(request.onLog, remaining, wanted, fallbackOutcome, errorsByKey, skippedKeys);
          } catch (err) {
            if (!isMaxTokensError(err)) throw err;
            logBatchOutcome(request.onLog, remaining, wanted, outcome, errorsByKey, skippedKeys);
          }
          continue;
        }
      }
      logBatchOutcome(request.onLog, batch, wanted, outcome, errorsByKey, skippedKeys);
    }
    body = lines.join("\n");
    gaps = missing();
  }
  if (gaps.length) {
    request.onLog("warn", `补图后正文第 ${gaps.map(g => g.line).join("、")} 行仍缺少图解，已带警告继续发布`);
  }
  return header + body;
}
