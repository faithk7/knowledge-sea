import { readFileSync } from "node:fs";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { visit } from "unist-util-visit";
import type { Code, Root } from "mdast";
import { normalizeBlockText, textOf } from "../content/blocks";
import { hasFrontmatterLikeBlockAtStart } from "../content/frontmatter";
import { isMechanismDiagram, renderMarkdown } from "../content/markdown";
import { validateMermaid } from "../content/mermaid";
import type { HarnessAdapter, HarnessRequest } from "../harness/types";
import { extractDiagramSpecs, renderDiagramDetailed, updateRepairCheckpointMarkdown } from "./paragraph-diagrams";

const MAX_VALIDATION_REPAIR_ROUNDS = 2;
const MECHANISM_RE = /^(?:机制(?:\s*[一二三四五六七八九十\d]+)?|mechanism(?:\s+\d+)?)\s*:\s*\S/i;

type BrokenMermaid = { line: number; endLine: number; error: string; source: string; previousError?: string };
type MissingMechanism = { line: number; section: string; text: string; previousError?: string };

function stripMermaidFence(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:mermaid)?\s*\r?\n([\s\S]*?)\r?\n?```$/i.exec(trimmed);
  return (fenced ? fenced[1]! : trimmed).trim();
}

function findRepairTargets(body: string, checkMechanisms: boolean): { brokenMermaid: BrokenMermaid[]; missingMechanisms: MissingMechanism[] } {
  const tree = unified().use(remarkParse).use(remarkGfm).parse(body) as Root;
  const brokenMermaid: BrokenMermaid[] = [];
  visit(tree, "code", (code: Code) => {
    if (code.lang !== "mermaid") return;
    const result = validateMermaid(code.value);
    if (!result.ok && code.position) {
      brokenMermaid.push({
        line: code.position.start.line,
        endLine: code.position.end.line,
        error: result.reason,
        source: code.value,
      });
    }
  });
  if (!checkMechanisms) return { brokenMermaid, missingMechanisms: [] };

  const missingMechanisms: MissingMechanism[] = [];
  const bodyLines = body.split("\n");
  const stack: Array<{ depth: number; title: string; line: number; startIdx: number; hasDiagram: boolean }> = [];
  const flush = (depth: number, endLineExclusive: number) => {
    while (stack.length && stack.at(-1)!.depth >= depth) {
      const section = stack.pop()!;
      if (!section.hasDiagram) {
        const startIdx = Math.min(section.startIdx, bodyLines.length);
        const endIdx = Math.max(startIdx, Math.min(endLineExclusive, bodyLines.length));
        const excerpt = bodyLines.slice(startIdx, endIdx).join("\n").slice(0, 1500).trim();
        missingMechanisms.push({
          line: section.line,
          section: section.title,
          text: excerpt || "请根据章节标题生成对应的机制图解",
        });
      }
    }
  };
  const brokenLines = new Set(brokenMermaid.map((b) => b.line));
  for (const node of tree.children) {
    if (node.type === "heading") {
      const line = node.position?.start.line ?? 1;
      flush(node.depth, Math.max(0, line - 1));
      const title = normalizeBlockText(textOf(node));
      if (node.depth >= 2 && MECHANISM_RE.test(title)) {
        stack.push({ depth: node.depth, title, line, startIdx: node.position?.end.line ?? line, hasDiagram: false });
      }
    } else {
      const section = stack.at(-1);
      if (section && !section.hasDiagram) {
        visit(node, "code", (code: Code) => {
          section.hasDiagram ||= isMechanismDiagram(code) ||
            (code.lang === "mermaid" && Boolean(code.position && brokenLines.has(code.position.start.line)));
        });
      }
    }
  }
  flush(1, bodyLines.length);
  return { brokenMermaid, missingMechanisms };
}

async function validateBody(
  stagingDir: string,
  lineOffset: number,
  articleSlugs: Set<string>,
  mechanismDiagrams: { requireSection: boolean } | undefined,
  body: string,
): Promise<string[]> {
  if (hasFrontmatterLikeBlockAtStart(body)) {
    return ["正文开头疑似残留 YAML frontmatter，拒绝发布"];
  }
  const errors: string[] = [];
  await renderMarkdown(body, {
    articleDir: stagingDir,
    lineOffset,
    articleSlugs,
    errors,
    assets: [],
    mechanismDiagrams,
  });
  return errors;
}

export async function validateAndRepairMarkdown(options: {
  adapter: HarnessAdapter;
  request: HarnessRequest;
  stagingDir: string;
  articleSlugs: Set<string>;
  mechanismDiagrams?: { requireSection: boolean };
  markdown: string;
  source?: string;
}): Promise<string> {
  const { adapter, request, stagingDir, articleSlugs, mechanismDiagrams, markdown } = options;
  const boundary = markdown.indexOf("\n---\n");
  if (boundary < 0) throw Object.assign(new Error("缺少正文边界"), { retryable: false });
  const start = boundary + 5;
  const header = markdown.slice(0, start);
  const lineOffset = header.split("\n").length - 1;
  let body = markdown.slice(start);
  let errors = await validateBody(stagingDir, lineOffset, articleSlugs, mechanismDiagrams, body);
  if (errors.length === 0) return markdown;

  let currentSource = options.source;
  if (currentSource && request.draftStore?.fingerprint) {
    request.draftStore.queue.saveRepairSource(request.jobId, request.draftStore.owner, request.draftStore.fingerprint, currentSource);
  }
  const mermaidErrors = new Map<string, string>();
  const mechanismErrors = new Map<string, string>();
  const mermaidRepairPrompt = readFileSync(new URL("../../../config/prompts/validation-repair.md", import.meta.url), "utf8");
  const diagramPrompt = readFileSync(new URL("../../../config/prompts/paragraph-diagrams.md", import.meta.url), "utf8");

  for (let round = 1; round <= MAX_VALIDATION_REPAIR_ROUNDS; round++) {
    request.signal.throwIfAborted();
    const { brokenMermaid, missingMechanisms } = findRepairTargets(body, Boolean(mechanismDiagrams));
    if (brokenMermaid.length === 0 && missingMechanisms.length === 0) break;
    for (const target of brokenMermaid) {
      const prev = mermaidErrors.get(target.source.trim());
      if (prev) target.previousError = prev;
    }
    for (const target of missingMechanisms) {
      const prev = mechanismErrors.get(target.section);
      if (prev) target.previousError = prev;
    }
    const lines = body.split("\n");
    const edits: Array<[number, number, string]> = [];
    let changed = false;

    if (brokenMermaid.length > 0) {
      request.onLog("warn", `第 ${round} 轮发布前校验修复：${brokenMermaid.length} 个 Mermaid 代码块未通过校验`);
      const repairReq: HarnessRequest = {
        ...request,
        profile: { ...request.profile },
        jobType: "repair_diagrams",
        repos: [],
        draftStore: undefined,
        systemPrompt: mermaidRepairPrompt,
        userPrompt: JSON.stringify(
          brokenMermaid.map(({ line, error, source, previousError }) =>
            previousError ? { line, error, source, previousError } : { line, error, source },
          ),
        ),
      };
      const result = await adapter.run(repairReq);
      request.signal.throwIfAborted();
      const byLine = new Map(brokenMermaid.map((b) => [b.line, b]));
      const fixedLines = new Set<number>();
      for (const item of extractDiagramSpecs(result.outputText)) {
        const obj = item && typeof item === "object" && !Array.isArray(item) ? (item as Record<string, unknown>) : undefined;
        if (!obj || typeof obj.line !== "number" || typeof obj.source !== "string") continue;
        const target = byLine.get(obj.line);
        if (!target || fixedLines.has(obj.line)) continue;
        const cleaned = stripMermaidFence(obj.source);
        const validated = validateMermaid(cleaned);
        if (validated.ok && target.line >= 1 && target.endLine <= lines.length && target.line <= target.endLine) {
          const openingLine = lines[target.line - 1] ?? "";
          const indent = /^[ \t]*/.exec(openingLine)?.[0] ?? "";
          if (openingLine.slice(indent.length).startsWith(">")) {
            const msg = "blockquote_fence: 引用块内的 Mermaid 围栏跳过自动替换";
            mermaidErrors.set(target.source.trim(), msg);
            request.onLog("warn", `Mermaid 修复跳过（第 ${target.line + lineOffset} 行）：${msg}`);
            continue;
          }
          const indentedBody = cleaned
            .split("\n")
            .map((line) => (line.length === 0 ? "" : `${indent}${line}`))
            .join("\n");
          edits.push([target.line, target.endLine, `${indent}\`\`\`mermaid\n${indentedBody}\n${indent}\`\`\``]);
          fixedLines.add(obj.line);
          mermaidErrors.delete(target.source.trim());
          changed = true;
        } else if (!validated.ok) {
          mermaidErrors.set(target.source.trim(), validated.reason);
          request.onLog("warn", `Mermaid 修复未通过（第 ${target.line + lineOffset} 行）：${validated.reason}`);
        }
      }
      for (const target of brokenMermaid) {
        if (!fixedLines.has(target.line) && !mermaidErrors.has(target.source.trim())) {
          mermaidErrors.set(target.source.trim(), "model_omitted: 模型未返回该 Mermaid 代码块修复结果");
        }
      }
    }

    if (missingMechanisms.length > 0) {
      request.onLog("warn", `第 ${round} 轮发布前校验修复：${missingMechanisms.length} 个「机制：」章节缺少图解`);
      const repairReq: HarnessRequest = {
        ...request,
        profile: { ...request.profile },
        jobType: "repair_diagrams",
        repos: [],
        draftStore: undefined,
        systemPrompt: diagramPrompt,
        userPrompt: JSON.stringify(missingMechanisms),
      };
      const result = await adapter.run(repairReq);
      request.signal.throwIfAborted();
      const byLine = new Map(missingMechanisms.map((m) => [m.line, m]));
      const fixedLines = new Set<number>();
      for (const item of extractDiagramSpecs(result.outputText)) {
        const rendered = renderDiagramDetailed(item);
        const line = rendered.line;
        if (!line) continue;
        const target = byLine.get(line);
        if (!target || fixedLines.has(line)) continue;
        if (rendered.ok && target.line >= 1 && target.line <= lines.length) {
          edits.push([target.line, target.line, `${lines[target.line - 1]}\n\n\`\`\`mermaid\n${rendered.source}\n\`\`\``]);
          fixedLines.add(line);
          mechanismErrors.delete(target.section);
          changed = true;
        } else if (!rendered.ok) {
          mechanismErrors.set(target.section, rendered.reason);
          request.onLog("warn", `机制图解修复未通过（${target.section}）：${rendered.reason}`);
        }
      }
      for (const target of missingMechanisms) {
        if (!fixedLines.has(target.line) && !mechanismErrors.has(target.section)) {
          mechanismErrors.set(target.section, "model_omitted: 模型未返回该机制章节图解");
        }
      }
    }

    if (changed) {
      edits.sort((a, b) => b[0] - a[0]);
      for (const [startLine, endLine, replacement] of edits) {
        const s = startLine - 1;
        if (s >= 0 && startLine <= endLine && endLine <= lines.length) {
          lines.splice(s, endLine - s, ...replacement.split("\n"));
        }
      }
      body = lines.join("\n");
      if (currentSource && request.draftStore?.fingerprint) {
        currentSource = updateRepairCheckpointMarkdown(currentSource, header + body);
        request.draftStore.queue.saveRepairSource(request.jobId, request.draftStore.owner, request.draftStore.fingerprint, currentSource);
      }
    }

    errors = await validateBody(stagingDir, lineOffset, articleSlugs, mechanismDiagrams, body);
    if (errors.length === 0) return header + body;
  }

  throw Object.assign(new Error(`Markdown 校验失败：${errors.join("；")}`), { retryable: false });
}
