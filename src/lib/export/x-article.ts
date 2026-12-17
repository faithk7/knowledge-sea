import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { mermaidTitle } from "../content/mermaid";
import { copyWeChatHtml } from "./wechat-mp";
import type { AuditIssue, AuditReport, ExportDocument, LocalArtifact, ResolvedAsset, XArticleExportResult, XArticleMediaAsset } from "./types";

type MdNode = {
  type: string;
  value?: string;
  depth?: number;
  lang?: string | null;
  url?: string;
  alt?: string | null;
  ordered?: boolean | null;
  align?: Array<"left" | "right" | "center" | null> | null;
  children?: MdNode[];
};

type XArticleExportOptions = {
  mermaidDiagrams?: Record<number, string | undefined> | Map<number, string>;
  assets?: Record<string, string>;
};

type RenderState = {
  issues: AuditIssue[];
  assets: Record<string, string>;
  mermaidDiagrams?: XArticleExportOptions["mermaidDiagrams"];
  mermaidIndexes: WeakMap<MdNode, number>;
  mediaIndexes: WeakMap<MdNode, number>;
  mediaAssets: XArticleMediaAsset[];
  imageCount: number;
  imageBytes: number;
  codeCount: number;
  tableCount: number;
  rawHtmlSeen: boolean;
};

type RichPair = {
  html: string;
  clipboard: string;
};

function pair(html: string, clipboard = html): RichPair {
  return { html, clipboard };
}

function combine(parts: RichPair[]): RichPair {
  return { html: parts.map((part) => part.html).join(""), clipboard: parts.map((part) => part.clipboard).join("") };
}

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

function inlinePlainText(node: MdNode, stripEmphasis = true): string {
  if (node.type === "text") {
    return stripEmphasis ? emphasisParts(node.value ?? "").map((part) => part.text).join("") : node.value ?? "";
  }
  if (node.type === "inlineCode" || node.type === "code") return node.value ?? "";
  if (node.type === "image") return node.alt ?? "";
  if (node.type === "break") return "\n";
  return (node.children ?? []).map((child) => inlinePlainText(child, stripEmphasis)).join("");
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

function mermaidValue(map: XArticleExportOptions["mermaidDiagrams"], index: number): string | undefined {
  if (!map) return undefined;
  return map instanceof Map ? map.get(index) : map[index];
}

function slugifyFilePart(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/[\\/:*?"<>|\s]+/g, "-")
    .replace(/[^a-z0-9\u4e00-\u9fff._-]+/gi, "")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function padded(index: number): string {
  return String(index).padStart(2, "0");
}

function extensionForMime(type: string): string {
  if (type === "image/jpeg") return "jpg";
  if (type === "image/gif") return "gif";
  if (type === "image/webp") return "webp";
  if (type === "image/svg+xml") return "svg";
  return "png";
}

function imageFilename(index: number, src: string, type: string): string {
  let name = "";
  try { name = decodeURIComponent(src.split(/[?#]/)[0] ?? ""); } catch { name = src.split(/[?#]/)[0] ?? ""; }
  const base = name.split(/[\\/]/).pop() ?? "";
  const match = /^([^.]+)\.(png|jpe?g|gif|webp|svg)$/i.exec(base);
  const stem = slugifyFilePart(match?.[1] ?? "") || "image";
  const ext = (match?.[2] ?? extensionForMime(type)).toLowerCase().replace("jpeg", "jpg");
  return `${padded(index)}-${stem}.${ext}`;
}

function registerMediaAsset(state: RenderState, node: MdNode, input: { kind: "mermaid" | "image"; filename: string; alt: string; caption?: string; dataUri: string; mimeType: string; bytes: number }): number {
  const index = state.mediaAssets.length + 1;
  state.mediaAssets.push({ index, ...input });
  state.mediaIndexes.set(node, index);
  state.imageCount += 1;
  state.imageBytes += input.bytes;
  return index;
}

function imagePlaceholder(index: number, label: string, filename: string): string {
  return `<strong>[图 ${index}：${escapeHtml(label)} — 请在此处粘贴或上传 ${escapeHtml(filename)}]</strong>`;
}

function serializeImage(node: MdNode, state: RenderState): RichPair {
  const src = node.url ?? "";
  const altText = node.alt ?? "";
  const alt = escapeHtml(altText);
  const directData = /^data:image\//i.test(src);
  const asset = directData ? null : lookupAsset(src, state.assets);
  const dataUri = directData ? src : asset?.dataUri;
  if (dataUri) {
    const type = mimeType(dataUri);
    const bytes = dataUriBytes(dataUri);
    const nextIndex = state.mediaAssets.length + 1;
    const filename = imageFilename(nextIndex, src || "image", type);
    const label = altText || filename;
    const index = registerMediaAsset(state, node, {
      kind: "image",
      filename,
      alt: altText,
      caption: altText || undefined,
      dataUri,
      mimeType: type,
      bytes,
    });
    const caption = altText ? `<span style="display:block;margin:.35rem 0 0;color:#667085;font-size:.85rem;text-align:center;">${alt}</span>` : "";
    return pair(
      `<img src="${escapeHtml(dataUri)}" alt="${alt}" style="display:block;max-width:100%;height:auto;margin:1em auto 0;border-radius:8px;" />${caption}`,
      imagePlaceholder(index, label, filename),
    );
  }
  if (/^https?:\/\//i.test(src)) {
    state.imageCount += 1;
    return pair(`<img src="${escapeHtml(src)}" alt="${alt}" style="display:block;max-width:100%;height:auto;margin:1em auto;border-radius:8px;" />`);
  }
  addIssue(state, "error", "missing-image", `本地图片 ${src} 没有可用的 data URI`);
  return pair(`<strong>⚠ 图片缺失：${escapeHtml(src)}</strong>`);
}

function serializeInlineChildren(node: MdNode, state: RenderState, context: { inLink?: boolean; inHeading?: boolean } = {}): RichPair {
  return combine((node.children ?? []).map((child) => serializeInline(child, state, context)));
}

function serializeInline(node: MdNode, state: RenderState, context: { inLink?: boolean; inHeading?: boolean } = {}): RichPair {
  switch (node.type) {
    case "text": {
      const html = emphasisParts(node.value ?? "").map((part) => {
        const escaped = escapeHtml(part.text);
        return part.role && !context.inLink ? `<strong>${escaped}</strong>` : escaped;
      }).join("");
      return pair(html);
    }
    case "strong": {
      const inner = serializeInlineChildren(node, state, context);
      return pair(`<strong>${inner.html}</strong>`, `<strong>${inner.clipboard}</strong>`);
    }
    case "emphasis": {
      const inner = serializeInlineChildren(node, state, context);
      return pair(`<em>${inner.html}</em>`, `<em>${inner.clipboard}</em>`);
    }
    case "delete": {
      const inner = serializeInlineChildren(node, state, context);
      return pair(`<del>${inner.html}</del>`, `<del>${inner.clipboard}</del>`);
    }
    case "inlineCode":
      return pair(`<code>${escapeHtml(node.value ?? "")}</code>`);
    case "break":
      return pair("<br />");
    case "image":
      return serializeImage(node, state);
    case "link": {
      const inner = serializeInlineChildren(node, state, { ...context, inLink: true });
      const href = node.url ?? "";
      if (/^https?:\/\//i.test(href)) {
        return pair(
          `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${inner.html}</a>`,
          `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${inner.clipboard}</a>`,
        );
      }
      if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
        addIssue(state, "warning", "unsafe-link-stripped", `已移除不安全的链接协议 ${href}`);
      } else {
        addIssue(state, "info", "relative-link-degraded", `X Articles 正文无法解析相对链接 ${href || "(空链接)"}，已保留为纯文本`);
      }
      return inner;
    }
    case "html":
      if (!state.rawHtmlSeen) {
        state.rawHtmlSeen = true;
        addIssue(state, "warning", "raw-html-stripped", "已移除原始 HTML（包含 script、class、id 或 data-* 风险内容）");
      }
      return pair("");
    case "footnoteReference":
      return pair("");
    default:
      return serializeInlineChildren(node, state, context);
  }
}

function renderMermaid(node: MdNode, state: RenderState): RichPair {
  const index = state.mermaidIndexes.get(node) ?? 0;
  const dataUri = mermaidValue(state.mermaidDiagrams, index);
  const title = mermaidTitle(node.value ?? "") || `Mermaid 图 ${index + 1}`;
  if (dataUri?.startsWith("data:image/png")) {
    const nextIndex = state.mediaAssets.length + 1;
    const filename = `${padded(nextIndex)}-diagram-${slugifyFilePart(title) || "mermaid"}.png`;
    const mediaIndex = registerMediaAsset(state, node, {
      kind: "mermaid",
      filename,
      alt: title,
      caption: title,
      dataUri,
      mimeType: "image/png",
      bytes: dataUriBytes(dataUri),
    });
    return pair(
      `<p style="margin:1.15em 0;text-align:center;"><img src="${escapeHtml(dataUri)}" alt="${escapeHtml(title)}" style="display:block;max-width:100%;height:auto;margin:0 auto;border-radius:8px;" /></p><p style="margin:.45em 0 1em;color:#667085;font-size:.9em;text-align:center;">${escapeHtml(title)}</p>`,
      `<p>${imagePlaceholder(mediaIndex, title, filename)}</p>`,
    );
  }
  addIssue(state, "error", "mermaid-rasterize-failed", `Mermaid 图 ${index + 1} 未提供可用的 PNG 栅格化结果`, { index });
  const message = `⚠ Mermaid 图 ${index + 1} 栅格化失败，请在导出前重试`;
  return pair(`<p><strong>${escapeHtml(message)}</strong></p>`);
}

function tableRows(node: MdNode): string[][] {
  return (node.children ?? []).map((row) => (row.children ?? []).map((cell) => normalizedText(inlinePlainText(cell))));
}

function tableText(node: MdNode): string {
  const rows = tableRows(node);
  if (rows.length === 0) return "";
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, column) => { widths[column] = Math.max(widths[column] ?? 0, cell.length); });
  }
  const line = (row: string[]) => `| ${row.map((cell, column) => cell.padEnd(widths[column] ?? 0, " ")).join(" | ")} |`;
  const separator = `| ${widths.map((width) => "-".repeat(Math.max(3, width))).join(" | ")} |`;
  return [line(rows[0] ?? []), separator, ...rows.slice(1).map(line)].join("\n");
}

function serializeTable(node: MdNode, state: RenderState): RichPair {
  state.tableCount += 1;
  const converted = `<pre><code>${escapeHtml(tableText(node))}</code></pre>`;
  return pair(converted);
}

function serializeBlock(node: MdNode, state: RenderState): RichPair {
  switch (node.type) {
    case "heading": {
      const depth = node.depth ?? 2;
      const tag = depth <= 2 ? "h2" : "h3";
      if (depth > 3) addIssue(state, "info", "heading-flattened", `X Articles 仅支持两级标题，${depth} 级标题已转为子标题`);
      const inner = serializeInlineChildren(node, state, { inHeading: true });
      return pair(`<${tag}>${inner.html}</${tag}>`, `<${tag}>${inner.clipboard}</${tag}>`);
    }
    case "paragraph": {
      const inner = serializeInlineChildren(node, state);
      return pair(`<p>${inner.html}</p>`, `<p>${inner.clipboard}</p>`);
    }
    case "blockquote": {
      const inner = combine((node.children ?? []).map((child) => serializeBlock(child, state)));
      return pair(`<blockquote>${inner.html}</blockquote>`, `<blockquote>${inner.clipboard}</blockquote>`);
    }
    case "list": {
      const tag = node.ordered ? "ol" : "ul";
      const items = (node.children ?? []).map((item) => combine((item.children ?? []).map((child) => {
        if (child.type === "paragraph") return serializeInlineChildren(child, state);
        return serializeBlock(child, state);
      })));
      return pair(
        `<${tag}>${items.map((item) => `<li>${item.html}</li>`).join("")}</${tag}>`,
        `<${tag}>${items.map((item) => `<li>${item.clipboard}</li>`).join("")}</${tag}>`,
      );
    }
    case "code": {
      if ((node.lang ?? "").toLowerCase() === "mermaid") return renderMermaid(node, state);
      state.codeCount += 1;
      const code = `<pre><code>${escapeHtml(node.value ?? "")}</code></pre>`;
      return pair(code);
    }
    case "table":
      return serializeTable(node, state);
    case "thematicBreak":
      return pair("<hr />");
    case "html":
      if (!state.rawHtmlSeen) {
        state.rawHtmlSeen = true;
        addIssue(state, "warning", "raw-html-stripped", "已移除原始 HTML（包含 script、class、id 或 data-* 风险内容）");
      }
      return pair("");
    case "footnoteDefinition":
    case "definition":
      return pair("");
    default:
      return node.children ? combine((node.children ?? []).map((child) => serializeBlock(child, state))) : pair("");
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

function inlineXPlainText(node: MdNode, state: RenderState): string {
  switch (node.type) {
    case "text":
      return emphasisParts(node.value ?? "").map((part) => part.text).join("");
    case "inlineCode":
    case "code":
      return node.value ?? "";
    case "image": {
      const index = state.mediaIndexes.get(node);
      if (index) return `[图 ${index}：${node.alt || "图片"}]`;
      return node.alt || `[图片：${node.url ?? "缺失"}]`;
    }
    case "break":
      return "\n";
    case "link": {
      const text = (node.children ?? []).map((child) => inlineXPlainText(child, state)).join("");
      const href = node.url ?? "";
      return /^https?:\/\//i.test(href) ? `${text} (${href})` : text;
    }
    case "html":
    case "footnoteReference":
      return "";
    default:
      return (node.children ?? []).map((child) => inlineXPlainText(child, state)).join("");
  }
}

function blockXPlainText(node: MdNode, state: RenderState): string {
  if (node.type === "code") {
    if ((node.lang ?? "").toLowerCase() === "mermaid") {
      const mediaIndex = state.mediaIndexes.get(node);
      const index = state.mermaidIndexes.get(node) ?? 0;
      const title = mermaidTitle(node.value ?? "") || `Mermaid 图 ${index + 1}`;
      return mediaIndex ? `[图 ${mediaIndex}：${title}]` : `[Mermaid 图 ${index + 1} 栅格化失败]`;
    }
    return node.value ?? "";
  }
  if (node.type === "table") return tableText(node);
  if (node.type === "list") {
    return (node.children ?? []).map((item, index) => `${node.ordered ? `${index + 1}.` : "-"} ${blockXPlainText(item, state)}`).join("\n");
  }
  if (node.type === "listItem" || node.type === "blockquote") {
    return (node.children ?? []).map((child) => blockXPlainText(child, state)).join("\n");
  }
  if (node.type === "thematicBreak") return "---";
  return inlineXPlainText(node, state);
}

function slugFilename(slug: string): string {
  return slug.replace(/[^a-z0-9\u4e00-\u9fff-]+/gi, "-").replace(/^-+|-+$/g, "") || "article";
}

export async function exportXArticle(document: ExportDocument, options: XArticleExportOptions = {}): Promise<XArticleExportResult> {
  const root = unified().use(remarkParse).use(remarkGfm).parse(document.markdown) as unknown as MdNode;
  const first = root.children?.[0];
  if (first?.type === "heading" && first.depth === 1 && normalizedText(inlinePlainText(first)) === normalizedText(document.title)) {
    root.children?.shift();
  }

  const mermaidIndexes = indexMermaidBlocks(root);
  const state: RenderState = {
    issues: [],
    assets: { ...(document.assets ?? {}), ...(options.assets ?? {}) },
    mermaidDiagrams: options.mermaidDiagrams,
    mermaidIndexes,
    mediaIndexes: new WeakMap(),
    mediaAssets: [],
    imageCount: 0,
    imageBytes: 0,
    codeCount: 0,
    tableCount: 0,
    rawHtmlSeen: false,
  };

  const rendered = combine((root.children ?? []).map((child) => serializeBlock(child, state)));
  if (state.tableCount > 0) {
    addIssue(state, "warning", "table-converted-for-x", `检测到 ${state.tableCount} 个 Markdown 表格；X Articles 不原生支持表格粘贴，已自动转为代码块排版`);
  }
  if (state.mediaAssets.length > 0) {
    addIssue(state, "info", "x-media-manual-upload", `X Articles 粘贴时会移除内嵌图片；请在编号占位符处逐张粘贴或上传媒体面板中的 ${state.mediaAssets.length} 张图片`);
  }

  const html = `<article class="x-article-export">${rendered.html}</article>`;
  const clipboardHtml = rendered.clipboard;
  const plainText = `${(root.children ?? []).map((child) => blockXPlainText(child, state)).filter((part) => part.trim()).join("\n\n")}\n`;
  const failures = state.issues.filter((issue) => issue.code === "mermaid-rasterize-failed").length;
  const audit: AuditReport = {
    target: "x-article",
    issues: state.issues,
    mermaidCount: countMermaid(mermaidIndexes, root),
    mermaidFailures: failures,
    imageCount: state.imageCount,
    imageBytes: state.imageBytes,
    footnoteCount: 0,
    codeCount: state.codeCount,
    codeFallbackLanguages: [],
    notesCount: document.notes?.length ?? 0,
    payloadBytes: textLength(clipboardHtml),
    plainTextBytes: textLength(plainText),
  };
  const base = slugFilename(document.slug);
  const artifacts: LocalArtifact[] = [
    { kind: "html", filename: `${base}.x-article.html`, mimeType: "text/html", content: html },
    { kind: "text", filename: `${base}.x-article.txt`, mimeType: "text/plain", content: plainText },
  ];
  return { title: document.title, html, clipboardHtml, plainText, mediaAssets: state.mediaAssets, audit, artifacts };
}

/** Copy rich X Articles HTML when supported, with the same plain-text fallback as the WeChat exporter. */
export async function copyXArticleHtml(clipboardHtml: string, plainText: string): Promise<"html" | "text" | "none"> {
  return copyWeChatHtml(clipboardHtml, plainText);
}

/** Copy plain text such as the article title. */
export async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {}
  }
  if (typeof document === "undefined") return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0;";
  document.body.append(textarea);
  textarea.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}

function blobFromDataUri(dataUri: string): { blob: Blob; mimeType: string } {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(dataUri);
  const type = match?.[1] || "application/octet-stream";
  const payload = match?.[3] ?? "";
  if (!match?.[2]) return { blob: new Blob([decodeURIComponent(payload)], { type }), mimeType: type };
  const binary = atob(payload.replace(/\s/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return { blob: new Blob([bytes], { type }), mimeType: type };
}

async function pngBlobFromDataUri(dataUri: string): Promise<Blob | null> {
  const source = blobFromDataUri(dataUri);
  if (source.mimeType === "image/png") return source.blob;
  if (typeof document === "undefined" || !source.mimeType.startsWith("image/")) return null;
  const url = URL.createObjectURL(source.blob);
  try {
    const image = new Image();
    image.decoding = "async";
    image.src = url;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth || 1;
    canvas.height = image.naturalHeight || 1;
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0);
    return await new Promise<Blob | null>((resolve) => canvas.toBlob((blob) => resolve(blob), "image/png"));
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Copy a media asset to the clipboard as PNG, rasterizing non-PNG browser-decodable images first. */
export async function copyImageDataUri(dataUri: string): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.clipboard || typeof ClipboardItem === "undefined") return false;
  const png = await pngBlobFromDataUri(dataUri);
  if (!png) return false;
  try {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
    return true;
  } catch {
    return false;
  }
}

/** Download a self-contained X Articles HTML archive. */
export function downloadXArticleHtml(html: string, title: string, slug = "article"): void {
  const documentHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>body{margin:0 auto;max-width:720px;padding:32px 18px;background:#fff;color:#0f1419;font:16px/1.75 system-ui,-apple-system,'PingFang SC','Microsoft YaHei',sans-serif}h2{font-size:1.55em;line-height:1.35}h3{font-size:1.25em}pre{padding:12px 14px;background:#f6f8fa;border-radius:8px;overflow-x:auto}code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}blockquote{margin-left:0;padding-left:1em;border-left:3px solid #d0d7de;color:#536471}img{max-width:100%}</style></head><body>${html}</body></html>`;
  const blob = new Blob([documentHtml], { type: "text/html;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${slugFilename(slug)}.x-article.html`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Download one media asset with its deterministic export filename. */
export function downloadMediaAsset(asset: XArticleMediaAsset): void {
  const { blob } = blobFromDataUri(asset.dataUri);
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = asset.filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
