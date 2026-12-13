import hljs from "highlight.js/lib/core";
import "../../components/code-highlight";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { MERMAID_MAX_SIZE, mermaidTitle, prepareMermaid } from "../content/mermaid";
import type { AuditIssue, AuditReport, ExportDocument, LocalArtifact, ResolvedAsset, WeChatExportResult, WeChatMermaidBlock } from "./types";

export const WECHAT_STYLES = {
  root: "color:#17212c;font-family:system-ui,-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;font-size:16px;line-height:1.78;letter-spacing:.01em;",
  h2: "margin:1.8em 0 .7em;color:#17212c;font-size:24px;font-weight:700;line-height:1.35;",
  h3: "margin:1.55em 0 .6em;color:#17212c;font-size:20px;font-weight:700;line-height:1.4;",
  h4: "margin:1.35em 0 .5em;color:#26303a;font-size:17px;font-weight:700;line-height:1.45;",
  p: "margin:.85em 0;color:#26303a;font-size:16px;line-height:1.78;",
  blockquote: "margin:1.2em 0;padding:.75em 1em;color:#4e5b66;background:#f5f7f8;border-left:4px solid #8fb7c6;font-size:15px;line-height:1.7;",
  ul: "margin:.85em 0 .85em 1.4em;padding:0;color:#26303a;",
  ol: "margin:.85em 0 .85em 1.4em;padding:0;color:#26303a;",
  li: "margin:.32em 0;line-height:1.72;",
  strong: "font-weight:700;color:#17212c;",
  em: "font-style:italic;color:#3e4b56;",
  del: "color:#7b8490;text-decoration:line-through;",
  inlineCode: "padding:.12em .32em;color:#a33f57;background:#f2edf0;border-radius:4px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.88em;",
  pre: "margin:1.15em 0;padding:14px 16px;color:#26303a;background:#f4f1e9;border:1px solid #e0d8c8;border-radius:8px;overflow-x:auto;font-size:13px;line-height:1.62;",
  code: "font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-word;",
  table: "width:100%;margin:1.2em 0;border-collapse:collapse;color:#26303a;font-size:14px;line-height:1.58;",
  th: "padding:9px 10px;color:#17212c;background:#edf3f4;border:1px solid #d6e0e2;font-weight:700;text-align:left;vertical-align:top;",
  td: "padding:9px 10px;border:1px solid #e1e5e7;vertical-align:top;",
  img: "display:block;max-width:100%;height:auto;margin:1em auto;border-radius:6px;",
  caption: "margin:.45em 0 1em;color:#737a82;font-size:13px;line-height:1.55;text-align:center;",
  hr: "margin:2em 0;border:0;border-top:1px solid #d9dee1;",
  sup: "color:#33708c;font-size:.72em;line-height:0;vertical-align:super;",
  footnotes: "margin:2em 0 0;padding-top:1em;border-top:1px solid #d9dee1;",
  footnoteTitle: "margin:0 0 .55em;color:#5e6873;font-size:14px;font-weight:700;",
  footnoteList: "margin:0 0 0 1.35em;padding:0;color:#66717b;font-size:13px;line-height:1.65;word-break:break-all;",
  emphasisKey: "padding:0 .12em;color:#8a5a00;background:#fff1a8;border-radius:3px;",
  emphasisPrinciple: "padding:0 .12em;color:#075a85;background:#dff1f0;border-radius:3px;",
  emphasisWarning: "padding:0 .12em;color:#9f3528;background:#f8e4df;border-radius:3px;",
  emphasisSuccess: "padding:0 .12em;color:#21633a;background:#e2f3e7;border-radius:3px;",
  warning: "margin:1em 0;padding:.75em 1em;color:#8a3b16;background:#fff4e5;border:1px solid #f0c996;border-radius:7px;font-size:14px;line-height:1.6;",
} as const;

export const WECHAT_TAG_WHITELIST = new Set([
  "section", "h2", "h3", "h4", "p", "blockquote", "ul", "ol", "li", "strong", "em", "del", "code", "pre",
  "table", "thead", "tbody", "tr", "th", "td", "img", "sup", "span", "hr", "br",
]);

const SYNTAX_STYLES: Record<string, string> = {
  keyword: "color:#8a2f62;",
  title: "color:#305f72;",
  function: "color:#075a85;",
  function_: "color:#075a85;",
  class: "color:#8a5a00;",
  class_: "color:#8a5a00;",
  string: "color:#276a3d;",
  number: "color:#9a4f00;",
  literal: "color:#6f4a9e;",
  comment: "color:#737a70;font-style:italic;",
  type: "color:#8a5a00;",
  built_in: "color:#963d2e;",
  attr: "color:#4f6f86;",
  attribute: "color:#4f6f86;",
  property: "color:#386e78;",
  variable: "color:#7a4d8d;",
  params: "color:#45515c;",
  operator: "color:#59636e;",
  punctuation: "color:#626b75;",
  meta: "color:#73664e;",
  regexp: "color:#2f6f73;",
  addition: "color:#21633a;background:#dcefdc;",
  deletion: "color:#9f3528;background:#f5dfdb;",
  symbol: "color:#6f4a9e;",
  name: "color:#305f72;",
  tag: "color:#305f72;",
  selector_tag: "color:#8a2f62;",
  selector_class: "color:#8a5a00;",
  selector_id: "color:#075a85;",
};

type MdNode = {
  type: string;
  value?: string;
  depth?: number;
  lang?: string | null;
  meta?: string | null;
  url?: string;
  alt?: string | null;
  ordered?: boolean | null;
  spread?: boolean | null;
  align?: Array<"left" | "right" | "center" | null> | null;
  children?: MdNode[];
};

type WeChatExportOptions = {
  mermaidDiagrams?: Record<number, string | undefined> | Map<number, string>;
  assets?: Record<string, string>;
};

type RenderState = {
  issues: AuditIssue[];
  references: string[];
  referenceIndexes: Map<string, number>;
  assets: Record<string, string>;
  mermaidDiagrams?: WeChatExportOptions["mermaidDiagrams"];
  mermaidIndexes: WeakMap<MdNode, number>;
  imageCount: number;
  imageBytes: number;
  codeCount: number;
  codeFallbackLanguages: string[];
  rawHtmlSeen: boolean;
};

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function textLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function normalizedText(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, " ").trim();
}

function addIssue(state: RenderState, severity: AuditIssue["severity"], code: string, message: string, details?: unknown) {
  state.issues.push({ severity, code, message, details });
}

function emphasisParts(text: string): Array<{ text: string; role?: string }> {
  // Browser-safe copy of the KS reading-emphasis parser in content/blocks.ts (which imports node:crypto).
  const parts: Array<{ text: string; role?: string }> = [];
  let start = 0;
  for (const match of text.matchAll(/==([^=\r\n]{1,80})==|::(principle|warning|success)\[([^\[\]\r\n]{1,80})\]/gu)) {
    const value = match[1] ?? match[3]!;
    if (value.trim() !== value) continue;
    if (match.index > start) parts.push({ text: text.slice(start, match.index) });
    parts.push({ text: value, role: match[2] ?? "key" });
    start = match.index + match[0].length;
  }
  if (start < text.length) parts.push({ text: text.slice(start) });
  return parts;
}

function emphasisStyle(role: string | undefined): string {
  if (role === "principle") return WECHAT_STYLES.emphasisPrinciple;
  if (role === "warning") return WECHAT_STYLES.emphasisWarning;
  if (role === "success") return WECHAT_STYLES.emphasisSuccess;
  return WECHAT_STYLES.emphasisKey;
}

function inlinePlainText(node: MdNode, stripEmphasis = true): string {
  if (node.type === "text") {
    return stripEmphasis ? emphasisParts(node.value ?? "").map((part) => part.text).join("") : node.value ?? "";
  }
  if (node.type === "inlineCode" || node.type === "code") return node.value ?? "";
  if (node.type === "image") return node.alt ?? "";
  if (node.type === "break") return "\n";
  return (node.children ?? []).map((child) => inlinePlainText(child, stripEmphasis)).join("");
}

function blockPlainText(node: MdNode): string {
  if (node.type === "code") return node.value ?? "";
  if (node.type === "table") {
    return (node.children ?? []).map((row) => (row.children ?? []).map((cell) => inlinePlainText(cell)).join(" | ")).join("\n");
  }
  if (node.type === "list") {
    return (node.children ?? []).map((item, index) => `${node.ordered ? `${index + 1}.` : "-"} ${blockPlainText(item)}`).join("\n");
  }
  if (node.type === "listItem" || node.type === "blockquote") {
    return (node.children ?? []).map(blockPlainText).join("\n");
  }
  return inlinePlainText(node);
}

function syntaxStyle(classes: string): string {
  for (const rawClass of classes.split(/\s+/)) {
    const token = rawClass.replace(/^hljs-/, "");
    if (SYNTAX_STYLES[token]) return SYNTAX_STYLES[token]!;
  }
  return "";
}

function inlineHighlightedHtml(highlighted: string): string {
  return highlighted.replace(/<span class="([^"]+)">/g, (_tag, classes: string) => {
    const style = syntaxStyle(classes);
    return style ? `<span style="${style}">` : "<span>";
  });
}

function highlightCode(raw: string, language: string, state: RenderState): string {
  const normalized = language.toLowerCase();
  if (!language || normalized === "text" || normalized === "txt" || normalized === "plaintext") {
    return escapeHtml(raw);
  }
  if (!hljs.getLanguage(normalized)) {
    if (!state.codeFallbackLanguages.includes(language)) state.codeFallbackLanguages.push(language);
    addIssue(state, "warning", "code-language-fallback", `代码语言 ${language} 不支持，已按纯文本导出`);
    return escapeHtml(raw);
  }
  try {
    const result = hljs.highlight(raw, { language: normalized, ignoreIllegals: true });
    return inlineHighlightedHtml(result.value);
  } catch {
    if (!state.codeFallbackLanguages.includes(language)) state.codeFallbackLanguages.push(language);
    addIssue(state, "warning", "code-highlight-fallback", `代码语言 ${language} 高亮失败，已按纯文本导出`);
    return escapeHtml(raw);
  }
}

function dataUriBytes(dataUri: string): number {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(dataUri);
  if (!match) return textLength(dataUri);
  if (!match[2]) return textLength(decodeURIComponent(match[3] ?? ""));
  const base64 = (match[3] ?? "").replace(/\s/g, "");
  return Math.max(0, Math.floor(base64.length * 3 / 4) - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0));
}

function mimeType(dataUri: string): string {
  return /^data:([^;,]+)/.exec(dataUri)?.[1] ?? "application/octet-stream";
}

function lookupAsset(src: string, assets: Record<string, string>): ResolvedAsset | null {
  let decoded = src;
  try { decoded = decodeURIComponent(src); } catch {}
  const clean = decoded.split(/[?#]/)[0] ?? decoded;
  const keys = [decoded, clean, clean.replace(/^\.\//, ""), clean.replace(/^\//, ""), `./${clean.replace(/^\.\//, "")}`];
  for (const key of keys) {
    const dataUri = assets[key];
    if (dataUri?.startsWith("data:image/")) return { source: src, dataUri, mimeType: mimeType(dataUri), bytes: dataUriBytes(dataUri) };
  }
  return null;
}

function mermaidValue(map: WeChatExportOptions["mermaidDiagrams"], index: number): string | undefined {
  if (!map) return undefined;
  return map instanceof Map ? map.get(index) : map[index];
}

function warningPlaceholder(message: string): string {
  return `<p style="${WECHAT_STYLES.warning}">⚠ ${escapeHtml(message)}</p>`;
}

function serializeInlineChildren(node: MdNode, state: RenderState, context: { inLink?: boolean; inHeading?: boolean } = {}): string {
  return (node.children ?? []).map((child) => serializeInline(child, state, context)).join("");
}

function referenceIndex(state: RenderState, url: string): number {
  const existing = state.referenceIndexes.get(url);
  if (existing) return existing;
  const index = state.references.push(url);
  state.referenceIndexes.set(url, index);
  return index;
}

function serializeImage(node: MdNode, state: RenderState): string {
  const src = node.url ?? "";
  const alt = escapeHtml(node.alt ?? "");
  if (/^data:image\//i.test(src)) {
    state.imageCount += 1;
    state.imageBytes += dataUriBytes(src);
    return `<img style="${WECHAT_STYLES.img}" src="${escapeHtml(src)}" alt="${alt}" />`;
  }
  if (/^https?:\/\//i.test(src)) {
    state.imageCount += 1;
    return `<img style="${WECHAT_STYLES.img}" src="${escapeHtml(src)}" alt="${alt}" />`;
  }
  const asset = lookupAsset(src, state.assets);
  if (asset) {
    state.imageCount += 1;
    state.imageBytes += asset.bytes;
    return `<img style="${WECHAT_STYLES.img}" src="${escapeHtml(asset.dataUri)}" alt="${alt}" />`;
  }
  addIssue(state, "error", "asset-missing", `本地图片 ${src} 没有可用的 data URI`);
  return `<span style="${WECHAT_STYLES.warning}">⚠ 图片缺失：${escapeHtml(src)}</span>`;
}

function serializeInline(node: MdNode, state: RenderState, context: { inLink?: boolean; inHeading?: boolean } = {}): string {
  switch (node.type) {
    case "text": {
      if (context.inLink || context.inHeading) return escapeHtml(node.value ?? "");
      return emphasisParts(node.value ?? "").map((part) => {
        const escaped = escapeHtml(part.text);
        return part.role ? `<span style="${emphasisStyle(part.role)}">${escaped}</span>` : escaped;
      }).join("");
    }
    case "strong":
      return `<strong style="${WECHAT_STYLES.strong}">${serializeInlineChildren(node, state, context)}</strong>`;
    case "emphasis":
      return `<em style="${WECHAT_STYLES.em}">${serializeInlineChildren(node, state, context)}</em>`;
    case "delete":
      return `<del style="${WECHAT_STYLES.del}">${serializeInlineChildren(node, state, context)}</del>`;
    case "inlineCode":
      return `<code style="${WECHAT_STYLES.inlineCode}">${escapeHtml(node.value ?? "")}</code>`;
    case "break":
      return "<br />";
    case "image":
      return serializeImage(node, state);
    case "link": {
      const text = serializeInlineChildren(node, state, { ...context, inLink: true });
      const href = node.url ?? "";
      if (/^mailto:/i.test(href)) return text;
      if (/^https?:\/\//i.test(href) || /^\/articles\/[^/?#]+\/?(?:[?#].*)?$/.test(href)) {
        const index = referenceIndex(state, href);
        return `${text}<sup style="${WECHAT_STYLES.sup}">[${index}]</sup>`;
      }
      addIssue(state, "warning", "link-skipped", `已跳过微信公众号不支持的正文链接 ${href || "(空链接)"}`);
      return text;
    }
    case "html":
      if (!state.rawHtmlSeen) {
        state.rawHtmlSeen = true;
        addIssue(state, "warning", "html-stripped", "已移除原始 HTML（包含 script、class、id 或 data-* 风险内容）");
      }
      return "";
    case "footnoteReference":
      return "";
    default:
      return serializeInlineChildren(node, state, context);
  }
}

function renderMermaid(node: MdNode, state: RenderState): string {
  const index = state.mermaidIndexes.get(node) ?? 0;
  const dataUri = mermaidValue(state.mermaidDiagrams, index);
  const title = mermaidTitle(node.value ?? "") || `Mermaid 图 ${index + 1}`;
  if (dataUri?.startsWith("data:image/png")) {
    state.imageCount += 1;
    state.imageBytes += dataUriBytes(dataUri);
    return `<p style="margin:1.15em 0;text-align:center;"><img style="${WECHAT_STYLES.img}" src="${escapeHtml(dataUri)}" alt="${escapeHtml(title)}" /></p><p style="${WECHAT_STYLES.caption}">${escapeHtml(title)}</p>`;
  }
  addIssue(state, "error", "mermaid-rasterize-failed", `Mermaid 图 ${index + 1} 未提供可用的 PNG 栅格化结果`, { index });
  return warningPlaceholder(`Mermaid 图 ${index + 1} 栅格化失败，请在导出前重试`);
}

function serializeTable(node: MdNode, state: RenderState): string {
  const rows = node.children ?? [];
  const [head, ...body] = rows;
  const renderCell = (cell: MdNode, tag: "th" | "td", column: number) => {
    const align = node.align?.[column];
    const style = `${WECHAT_STYLES[tag]}${align ? `text-align:${align};` : ""}`;
    return `<${tag} style="${style}">${serializeInlineChildren(cell, state)}</${tag}>`;
  };
  const headHtml = head ? `<thead><tr>${(head.children ?? []).map((cell, index) => renderCell(cell, "th", index)).join("")}</tr></thead>` : "";
  const bodyHtml = body.map((row) => `<tr>${(row.children ?? []).map((cell, index) => renderCell(cell, "td", index)).join("")}</tr>`).join("");
  return `<table style="${WECHAT_STYLES.table}">${headHtml}<tbody>${bodyHtml}</tbody></table>`;
}

function serializeBlock(node: MdNode, state: RenderState): string {
  switch (node.type) {
    case "heading": {
      const depth = Math.min(4, Math.max(2, node.depth ?? 2)) as 2 | 3 | 4;
      const tag = `h${depth}` as "h2" | "h3" | "h4";
      return `<${tag} style="${WECHAT_STYLES[tag]}">${serializeInlineChildren(node, state, { inHeading: true })}</${tag}>`;
    }
    case "paragraph":
      return `<p style="${WECHAT_STYLES.p}">${serializeInlineChildren(node, state)}</p>`;
    case "blockquote": {
      const inner = (node.children ?? []).map((child) => serializeBlock(child, state)).join("");
      return `<blockquote style="${WECHAT_STYLES.blockquote}">${inner}</blockquote>`;
    }
    case "list": {
      const tag = node.ordered ? "ol" : "ul";
      const items = (node.children ?? []).map((item) => {
        const inner = (item.children ?? []).map((child) => {
          if (child.type === "paragraph") return serializeInlineChildren(child, state);
          return serializeBlock(child, state);
        }).join("");
        return `<li style="${WECHAT_STYLES.li}">${inner}</li>`;
      }).join("");
      return `<${tag} style="${WECHAT_STYLES[tag]}">${items}</${tag}>`;
    }
    case "code": {
      if ((node.lang ?? "").toLowerCase() === "mermaid") return renderMermaid(node, state);
      state.codeCount += 1;
      const highlighted = highlightCode(node.value ?? "", node.lang ?? "", state);
      return `<pre style="${WECHAT_STYLES.pre}"><code style="${WECHAT_STYLES.code}">${highlighted}</code></pre>`;
    }
    case "table":
      return serializeTable(node, state);
    case "thematicBreak":
      return `<hr style="${WECHAT_STYLES.hr}" />`;
    case "html":
      if (!state.rawHtmlSeen) {
        state.rawHtmlSeen = true;
        addIssue(state, "warning", "html-stripped", "已移除原始 HTML（包含 script、class、id 或 data-* 风险内容）");
      }
      return "";
    case "footnoteDefinition":
    case "definition":
      return "";
    default:
      return node.children ? (node.children ?? []).map((child) => serializeBlock(child, state)).join("") : "";
  }
}

function indexMermaidBlocks(root: MdNode): WeakMap<MdNode, number> {
  const indexes = new WeakMap<MdNode, number>();
  let index = 0;
  const walk = (node: MdNode) => {
    if (node.type === "code" && (node.lang ?? "").toLowerCase() === "mermaid") {
      indexes.set(node, index);
      index += 1;
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(root);
  return indexes;
}

function countMermaid(indexes: WeakMap<MdNode, number>, root: MdNode): number {
  let count = 0;
  const walk = (node: MdNode) => {
    if (indexes.has(node)) count += 1;
    for (const child of node.children ?? []) walk(child);
  };
  walk(root);
  return count;
}

function extractMermaidBlocks(markdown: string): WeChatMermaidBlock[] {
  const root = unified().use(remarkParse).use(remarkGfm).parse(markdown) as unknown as MdNode;
  const indexes = indexMermaidBlocks(root);
  const blocks: WeChatMermaidBlock[] = [];
  const walk = (node: MdNode) => {
    if (indexes.has(node)) {
      blocks.push({ index: indexes.get(node)!, source: node.value ?? "", title: mermaidTitle(node.value ?? "") });
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(root);
  return blocks;
}

export function getWeChatMermaidBlocks(markdown: string): WeChatMermaidBlock[] {
  return extractMermaidBlocks(markdown);
}

function slugFilename(slug: string): string {
  return slug.replace(/[^a-z0-9\u4e00-\u9fff-]+/gi, "-").replace(/^-+|-+$/g, "") || "article";
}

export async function exportWeChatMp(document: ExportDocument, options: WeChatExportOptions = {}): Promise<WeChatExportResult> {
  const root = unified().use(remarkParse).use(remarkGfm).parse(document.markdown) as unknown as MdNode;
  const first = root.children?.[0];
  if (first?.type === "heading" && first.depth === 1 && normalizedText(inlinePlainText(first)) === normalizedText(document.title)) {
    root.children?.shift();
  }

  const mermaidIndexes = indexMermaidBlocks(root);
  const state: RenderState = {
    issues: [],
    references: [],
    referenceIndexes: new Map(),
    assets: { ...(document.assets ?? {}), ...(options.assets ?? {}) },
    mermaidDiagrams: options.mermaidDiagrams,
    mermaidIndexes,
    imageCount: 0,
    imageBytes: 0,
    codeCount: 0,
    codeFallbackLanguages: [],
    rawHtmlSeen: false,
  };

  const body = (root.children ?? []).map((child) => serializeBlock(child, state)).join("");
  const footnotes = state.references.length > 0
    ? `<section style="${WECHAT_STYLES.footnotes}"><h2 style="${WECHAT_STYLES.footnoteTitle}">参考链接</h2><ol style="${WECHAT_STYLES.footnoteList}">${state.references.map((url) => `<li>${escapeHtml(url)}</li>`).join("")}</ol></section>`
    : "";
  const html = `<section style="${WECHAT_STYLES.root}">${body}${footnotes}</section>`;

  const plainBody = (root.children ?? []).map(blockPlainText).filter((part) => part.trim()).join("\n\n");
  const plainReferences = state.references.map((url, index) => `[${index + 1}] ${url}`).join("\n");
  const plainText = `${plainBody}${plainReferences ? `\n\n参考链接\n${plainReferences}` : ""}\n`;
  const failures = state.issues.filter((issue) => issue.code === "mermaid-rasterize-failed").length;
  const audit: AuditReport = {
    target: "wechat-mp",
    issues: state.issues,
    mermaidCount: countMermaid(mermaidIndexes, root),
    mermaidFailures: failures,
    imageCount: state.imageCount,
    imageBytes: state.imageBytes,
    footnoteCount: state.references.length,
    codeCount: state.codeCount,
    codeFallbackLanguages: state.codeFallbackLanguages,
    notesCount: document.notes?.length ?? 0,
    payloadBytes: textLength(html),
    plainTextBytes: textLength(plainText),
  };
  const base = slugFilename(document.slug);
  const artifacts: LocalArtifact[] = [
    { kind: "html", filename: `${base}.wechat.html`, mimeType: "text/html", content: html },
    { kind: "text", filename: `${base}.wechat.txt`, mimeType: "text/plain", content: plainText },
  ];
  return { html, plainText, audit, references: state.references, artifacts };
}

type RasterizeInput = WeChatMermaidBlock[] | string[];

function normalizedRasterizeInput(input: RasterizeInput): WeChatMermaidBlock[] {
  return input.map((item, index) => typeof item === "string" ? { index, source: item } : item);
}

function svgDimensions(svg: string): { width: number; height: number } | null {
  const viewBox = /viewBox=["']\s*([-\d.]+)\s+([-\d.]+)\s+([\d.]+)\s+([\d.]+)\s*["']/i.exec(svg);
  if (!viewBox) return null;
  return { width: Number(viewBox[3]), height: Number(viewBox[4]) };
}

async function svgToPngDataUri(svg: string, scale: number): Promise<string> {
  const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.decoding = "async";
    image.src = url;
    await image.decode();
    const fallback = svgDimensions(svg) ?? { width: 800, height: 420 };
    const width = image.naturalWidth || fallback.width;
    const height = image.naturalHeight || fallback.height;
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.ceil(width * scale));
    canvas.height = Math.max(1, Math.ceil(height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D unavailable");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.scale(scale, scale);
    ctx.drawImage(image, 0, 0, width, height);
    return canvas.toDataURL("image/png");
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Rasterize Mermaid source blocks through KS's existing sandboxed /mermaid-renderer.js iframe. */
export async function rasterizeMermaidDiagrams(
  input: RasterizeInput,
  options: { timeoutMs?: number; scale?: number; theme?: "light" | "dark" } = {},
): Promise<Record<number, string>> {
  const blocks = normalizedRasterizeInput(input);
  if (blocks.length === 0 || typeof document === "undefined") return {};
  const timeoutMs = options.timeoutMs ?? 15000;
  const scale = options.scale ?? 2;
  const theme = options.theme ?? "light";
  const sources = blocks.map(({ source }) => prepareMermaid(source) ?? "");
  const renderId = Date.now() + Math.floor(Math.random() * 1000);
  const library = `${location.origin}/media/mermaid.min.js`;
  const renderer = `${location.origin}/mermaid-renderer.js`;
  const frame = document.createElement("iframe");
  frame.title = "Mermaid 微信导出渲染器";
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  frame.style.cssText = "position:fixed;left:0;top:0;width:960px;height:600px;opacity:0;z-index:-1;border:0;pointer-events:none;";
  frame.srcdoc = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${library} ${renderer}; style-src 'unsafe-inline'"><script src="${library}"></script><script src="${renderer}"></script>`;

  return await new Promise((resolve, reject) => {
    let ready = false;
    let done = false;
    const timer = setTimeout(() => finish(undefined, {}), timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      window.removeEventListener("message", receive);
      frame.remove();
    };
    const finish = (error?: Error, result?: Record<number, string>) => {
      if (done) return;
      done = true;
      cleanup();
      if (error) reject(error);
      else resolve(result ?? {});
    };
    const postRender = () => {
      frame.contentWindow?.postMessage({ sources, maxSize: MERMAID_MAX_SIZE, theme, renderId }, "*");
    };
    const receive = (event: MessageEvent) => {
      if (event.source !== frame.contentWindow || event.origin !== "null") return;
      const data = event.data as { type?: unknown; renderId?: unknown; diagrams?: unknown };
      if (data.type === "mermaid-renderer-ready") {
        ready = true;
        postRender();
        return;
      }
      if (!ready || data.renderId !== renderId || !Array.isArray(data.diagrams)) return;
      void (async () => {
        const output: Record<number, string> = {};
        const diagrams = data.diagrams as unknown[];
        await Promise.all(diagrams.map(async (svg: unknown, index: number) => {
          if (typeof svg !== "string") return;
          try {
            output[blocks[index]?.index ?? index] = await svgToPngDataUri(svg, scale);
          } catch {
            // A missing entry is reported by exportWeChatMp as a rasterization failure.
          }
        }));
        finish(undefined, output);
      })().catch((error: unknown) => finish(error instanceof Error ? error : new Error("Mermaid 栅格化失败")));
    };
    window.addEventListener("message", receive);
    document.body.append(frame);
  });
}

/** Copy rich HTML when the browser supports ClipboardItem; otherwise gracefully copy plain text. */
export async function copyWeChatHtml(html: string, plainText: string): Promise<"html" | "text" | "none"> {
  if (typeof navigator !== "undefined" && navigator.clipboard && typeof ClipboardItem !== "undefined") {
    try {
      const item = new ClipboardItem({
        "text/html": new Blob([html], { type: "text/html" }),
        "text/plain": new Blob([plainText], { type: "text/plain" }),
      });
      await navigator.clipboard.write([item]);
      return "html";
    } catch {
      // Fall through to the plain-text copy path.
    }
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(plainText);
      return "text";
    } catch {
      // Fall through to the legacy textarea path.
    }
  }
  if (typeof document === "undefined") return "none";
  const textarea = document.createElement("textarea");
  textarea.value = plainText;
  textarea.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0;";
  document.body.append(textarea);
  textarea.select();
  try {
    return document.execCommand("copy") ? "text" : "none";
  } catch {
    return "none";
  } finally {
    textarea.remove();
  }
}

/** Download a single self-contained HTML document; article images are already embedded as data URIs. */
export function downloadWeChatHtml(html: string, title: string, slug = "article"): void {
  const documentHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head><body style="margin:0 auto;max-width:720px;padding:32px 18px;background:#ffffff;">${html}</body></html>`;
  const blob = new Blob([documentHtml], { type: "text/html;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${slugFilename(slug)}.wechat.html`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
