import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import rehypeStringify from "rehype-stringify";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import { visit } from "unist-util-visit";
import type { Code, Root } from "mdast";
import { makeBlockId, normalizeBlockText, proseParts } from "./blocks";
import { mermaidTitle, prepareMermaid } from "./mermaid";

export type Asset = { src: string; name: string };
export type ArticleHeading = { id: string; text: string; depth: number };

export type RenderContext = {
  articleDir: string;
  /** 正文起始行在文件中的偏移，用于报告真实行号 */
  lineOffset: number;
  articleSlugs: Set<string>;
  errors: string[];
  assets: Asset[];
  headings?: ArticleHeading[];
  mechanismDiagrams?: { requireSection: boolean };
};



type HastNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

const ANCHOR_TAGS = new Set(["p", "h2", "h3", "h4", "pre", "blockquote", "li"]);

function readingEmphasis(node: HastNode) {
  if (!node.children || /^(?:pre|code|a|h[1-6])$/.test(node.tagName ?? "")) return;
  node.children = node.children.flatMap((child): HastNode[] => {
    if (child.type !== "text" || !/==|::/.test(child.value ?? "")) {
      readingEmphasis(child);
      return [child];
    }
    return proseParts(child.value ?? "").map(({ text, role }) => {
      const value = { type: "text", value: text };
      return role ? { type: "element", tagName: "span", properties: { dataEmphasis: role }, children: [value] } : value;
    });
  });
}

function hastText(node: HastNode): string {
  return `${node.value ?? ""}${(node.children ?? []).map(hastText).join("")}`;
}

/** 给可锚定的最外层内容块写入确定性 ID；嵌套块只保留外层锚点，避免重复定位。 */
function rehypeBlockIds() {
  return (tree: HastNode) => {
    const counts = new Map<string, number>();
    const walk = (node: HastNode, insideAnnotated: boolean) => {
      const tag = node.tagName ?? "";
      const isAnchor = node.type === "element" && ANCHOR_TAGS.has(tag);
      let childInside = insideAnnotated;
      if (!insideAnnotated && isAnchor) {
        const text = normalizeBlockText(hastText(node));
        if (text) {
          const occurrence = counts.get(text) ?? 0;
          counts.set(text, occurrence + 1);
          node.properties = { ...(node.properties ?? {}), dataBlockId: makeBlockId(text, occurrence) };
        }
        childInside = true;
      }
      for (const child of node.children ?? []) walk(child, childInside);
    };
    walk(tree, false);
  };
}

function rehypeArticleHeadings(headings?: ArticleHeading[]) {
  return (tree: HastNode) => {
    if (!headings) return;
    const usedIds = new Set<string>();
    for (const node of tree.children ?? []) {
      if (node.type !== "element" || !/^h[2-6]$/.test(node.tagName ?? "")) continue;
      const text = normalizeBlockText(hastText(node));
      if (!text) continue;
      const stem = text.toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, "-").replace(/^-|-$/g, "");
      const base = `section-${stem || "heading"}`;
      let id = base;
      for (let suffix = 2; usedIds.has(id); suffix++) id = `${base}-${suffix}`;
      usedIds.add(id);
      node.properties = { ...node.properties, id };
      headings.push({ id, text, depth: Number(node.tagName![1]) });
    }
  };
}

const sanitizeSchema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    span: [...(defaultSchema.attributes?.span ?? []), "dataEmphasis"],
    "*": [...(defaultSchema.attributes?.["*"] ?? []), "dataBlockId"],
  },
};

const IMAGE_TYPES = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"]);
const SAFE_SCHEMES = new Set(["http", "https", "mailto"]);
const SVG_UNSAFE = /<script|<foreignObject|\son[a-z]+\s*=|javascript:|<iframe|<embed|<object/i;

function resolveAsset(rawUrl: string, ctx: RenderContext): Asset | string {
  let rel: string;
  try {
    rel = decodeURIComponent(rawUrl.split(/[?#]/)[0]!);
  } catch {
    return "资源路径编码无效";
  }
  if (rel.includes("\\") || rel.includes("\0")) return "资源路径含非法字符";

  let assetsRoot: string;
  try {
    assetsRoot = realpathSync(resolve(ctx.articleDir, "assets"));
  } catch {
    return "文章目录下没有 assets/ 目录";
  }
  let real: string;
  try {
    real = realpathSync(resolve(ctx.articleDir, rel));
  } catch {
    return "资源文件不存在";
  }
  if (!real.startsWith(assetsRoot + sep)) return "资源必须位于本文章的 assets/ 目录内";
  if (!statSync(real).isFile()) return "资源不是普通文件";
  const ext = extname(real).toLowerCase();
  if (!IMAGE_TYPES.has(ext)) return `不支持的资源类型 ${ext || "(无扩展名)"}，仅支持图片`;

  const data = readFileSync(real);
  if (ext === ".svg" && SVG_UNSAFE.test(data.toString("utf8"))) {
    return "SVG 含脚本或外部嵌入，不允许发布";
  }
  const name = `${createHash("sha256").update(data).digest("hex").slice(0, 32)}${ext}`;
  return { src: real, name };
}

type UrlCheck = "ok" | "asset" | { error: string };

function checkUrl(url: string, isImage: boolean, ctx: RenderContext): UrlCheck {
  // 去掉空白和控制字符后再判断协议，防止 "java\nscript:" 之类的绕过
  const compact = url.replace(/[\u0000- \u007f]/g, "");
  if (compact.startsWith("#")) return "ok";
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(compact)?.[1]?.toLowerCase();
  if (scheme) {
    if (!SAFE_SCHEMES.has(scheme)) return { error: `不允许的链接协议 ${scheme}:` };
    return isImage && scheme === "mailto" ? { error: "图片不能使用 mailto:" } : "ok";
  }
  if (compact.startsWith("//")) return { error: "不允许协议相对链接" };
  if (compact.startsWith("/")) {
    const slug = /^\/articles\/([^/?#]+)\/?(?:[?#].*)?$/.exec(compact)?.[1];
    if (isImage || !slug) return { error: "站内链接只支持 /articles/<slug>/" };
    return ctx.articleSlugs.has(slug) ? "ok" : { error: `链接的文章 ${slug} 不存在或未发布` };
  }
  return "asset";
}

export function isMechanismDiagram(code: Code): boolean {
  if (code.lang === "mermaid") {
    return Boolean(mermaidTitle(code.value) && prepareMermaid(code.value) && code.value.trim().split("\n").slice(1).some((line) => {
      const content = line.trim();
      return content && !/^(?:accTitle:|accDescr:|%%)/i.test(content);
    }));
  }
  return (code.lang === "text" || code.lang === "plaintext") &&
    /(?:[←→↔↑↓⇒├└]|--?>|<--?|<->)/u.test(code.value) &&
    (code.value.match(/[\p{L}\p{N}]+/gu)?.length ?? 0) >= 2;
}

function checkMechanismDiagrams(tree: Root, ctx: RenderContext) {
  if (!ctx.mechanismDiagrams) return;
  const sections: { depth: number; title: string; line: number; hasDiagram: boolean }[] = [];
  let foundMechanism = false;
  const closeSections = (depth: number) => {
    while (sections.length && sections.at(-1)!.depth >= depth) {
      const section = sections.pop()!;
      if (!section.hasDiagram) {
        ctx.errors.push(`第 ${section.line} 行：「${section.title}」需要一张带 accTitle 的 Mermaid 图或带箭头或树线的 text 文本图`);
      }
    }
  };
  for (const node of tree.children) {
    if (node.type === "heading") {
      closeSections(node.depth);
      let text = "";
      visit(node, (part) => {
        if (part.type === "text" || part.type === "inlineCode") text += part.value;
      });
      const title = normalizeBlockText(text);
      if (node.depth >= 2 && /^(?:机制(?:\s*[一二三四五六七八九十\d]+)?|mechanism(?:\s+\d+)?)\s*:\s*\S/i.test(title)) {
        foundMechanism = true;
        sections.push({ depth: node.depth, title, line: (node.position?.start.line ?? 1) + ctx.lineOffset, hasDiagram: false });
      }
    } else {
      const section = sections.at(-1);
      if (section && !section.hasDiagram) visit(node, "code", (code) => { section.hasDiagram ||= isMechanismDiagram(code); });
    }
  }
  closeSections(1);
  if (ctx.mechanismDiagrams.requireSection && !foundMechanism) {
    ctx.errors.push("关联仓库的生成文章至少需要一个「机制：名称」章节，并在该章节配图");
  }
}

function transform(ctx: RenderContext) {
  return (tree: Root) => {
    const first = tree.children[0];
    if (first?.type === "heading" && first.depth === 1) tree.children.shift();

    const at = (n: { position?: { start: { line: number } } }) =>
      `第 ${(n.position?.start.line ?? 1) + ctx.lineOffset} 行`;

    visit(tree, (node) => {
      if (node.type === "html") {
        ctx.errors.push(`${at(node)}：不允许原始 HTML（含 HTML 注释），请改用 Markdown 语法`);
        return;
      }
      if (node.type === "code" && node.lang === "mermaid") {
        if (!prepareMermaid(node.value)) {
          ctx.errors.push(`${at(node)}：Mermaid 只允许简短的 flowchart、sequenceDiagram、stateDiagram-v2、erDiagram、classDiagram、mindmap 或 timeline，以及纯文本标签`);
        }
        return;
      }
      if (node.type !== "link" && node.type !== "image" && node.type !== "definition") return;
      const isImage = node.type === "image";
      const check = checkUrl(node.url, isImage, ctx);
      if (typeof check === "object") {
        ctx.errors.push(`${at(node)}：${check.error}（${node.url}）`);
      } else if (check === "asset") {
        const asset = resolveAsset(node.url, ctx);
        if (typeof asset === "string") {
          ctx.errors.push(`${at(node)}：${asset}（${node.url}）`);
        } else {
          ctx.assets.push(asset);
          node.url = `/media/${asset.name}`;
        }
      }
    });
    checkMechanismDiagrams(tree, ctx);
  };
}

export async function renderMarkdown(body: string, ctx: RenderContext): Promise<string> {
  const file = await unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(() => transform(ctx))
    .use(remarkRehype)
    .use(() => readingEmphasis)
    .use(rehypeBlockIds)
    .use(rehypeSanitize, sanitizeSchema)
    .use(rehypeArticleHeadings, ctx.headings)
    .use(rehypeStringify)
    .process(body);
  return String(file);
}
