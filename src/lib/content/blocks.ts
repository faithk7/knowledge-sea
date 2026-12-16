import { createHash } from "node:crypto";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

type MdastNode = {
  type: string;
  depth?: number;
  value?: string;
  children?: MdastNode[];
};

export type ContentBlock = {
  id: string;
  kind: "paragraph" | "heading" | "code" | "quote" | "list-item";
  text: string;
  section: string | null;
};

export function normalizeBlockText(text: string): string {
  return text.normalize("NFKC").replace(/\s+/g, " ").trim();
}

export function makeBlockId(text: string, occurrence: number): string {
  const hash = createHash("sha256").update(normalizeBlockText(text)).digest("hex").slice(0, 12);
  return `b-${hash}-${occurrence}`;
}

// Parse only plain text runs. Display text and note anchors must omit the same delimiters.
export function proseParts(text: string) {
  const parts: { text: string; role?: string }[] = [];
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

export function textOf(node: MdastNode, prose = true): string {
  if (prose && node.type === "text" && node.value && /==|::/.test(node.value)) {
    return proseParts(node.value).map(part => part.text).join("");
  }
  const inside = prose && !["heading", "link", "linkReference"].includes(node.type);
  return (node.value ?? "") + (node.children ?? []).map(child => textOf(child, inside)).join("");
}

function blockKind(node: MdastNode): ContentBlock["kind"] | null {
  if (node.type === "paragraph") return "paragraph";
  if (node.type === "heading" && node.depth !== undefined && node.depth >= 2 && node.depth <= 4) return "heading";
  if (node.type === "code") return "code";
  if (node.type === "blockquote") return "quote";
  if (node.type === "listItem") return "list-item";
  return null;
}

/** 与渲染管线使用同一套哈希与出现序号，提取可锚定的最外层内容块。 */
export function extractBlocks(markdown: string): ContentBlock[] {
  const tree = unified().use(remarkParse).use(remarkGfm).parse(markdown) as MdastNode;
  const blocks: ContentBlock[] = [];
  const counts = new Map<string, number>();
  let section: string | null = null;

  const walk = (node: MdastNode, insideAnnotated: boolean) => {
    const kind = blockKind(node);
    const text = normalizeBlockText(textOf(node));
    let childInside = insideAnnotated;

    if ((node.type === "heading" && node.depth === 2) || (node.type === "heading" && node.depth === 3)) {
      section = text || section;
    }

    if (!insideAnnotated && kind && text) {
      const base = normalizeBlockText(text);
      const occurrence = counts.get(base) ?? 0;
      counts.set(base, occurrence + 1);
      blocks.push({ id: makeBlockId(text, occurrence), kind, text, section });
      childInside = true;
    }

    for (const child of node.children ?? []) walk(child, childInside);
  };

  walk(tree, false);
  return blocks;
}
