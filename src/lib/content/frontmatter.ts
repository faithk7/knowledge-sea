import { parse as parseYaml } from "yaml";

const FRONTMATTER_KEYS = new Set([
  "slug",
  "title",
  "summary",
  "topics",
  "tags",
  "language",
  "status",
  "access",
  "published_at",
  "updated_at",
  "recommended",
  "related",
  "source",
]);

const FENCE = /^```(?:markdown|md|yaml|yml)?[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/i;
const YAML_KEY = /^([A-Za-z_][A-Za-z0-9_-]*):(?:\s|$)/;
const MARKDOWN_HEADING = /^#{1,6}\s/;

export function stripMarkdownFence(text: string): string {
  let current = text.trim().replace(/^\uFEFF/, "").trim();
  for (let i = 0; i < 3; i += 1) {
    const inner = FENCE.exec(current)?.[1]?.trim();
    if (!inner || inner === current) return current;
    current = inner;
  }
  return current;
}

function isDelimiter(line: string): boolean {
  return /^---[ \t]*$/.test(line);
}

function yamlKey(line: string): string | null {
  return YAML_KEY.exec(line)?.[1] ?? null;
}

function yamlShaped(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) return true;
  if (/^\s/.test(line)) return true;
  if (/^-\s+/.test(trimmed)) return true;
  return yamlKey(line) !== null;
}

function openingLooksLikeFrontmatter(lines: string[], index: number): boolean {
  if (!isDelimiter(lines[index] ?? "")) return false;
  const end = Math.min(lines.length, index + 16);
  for (let i = index + 1; i < end; i += 1) {
    const line = lines[i] ?? "";
    if (isDelimiter(line)) return false;
    const key = yamlKey(line);
    if (key && FRONTMATTER_KEYS.has(key)) return true;
    if (!yamlShaped(line)) return false;
  }
  return false;
}

function consumeBlock(lines: string[], opening: number): { yaml: string; body: string } {
  let closing = -1;
  let markdownStart = -1;
  const scanEnd = Math.min(lines.length, opening + 201);
  for (let i = opening + 1; i < scanEnd; i += 1) {
    const line = lines[i] ?? "";
    if (isDelimiter(line)) {
      closing = i;
      break;
    }
    // A heading followed by prose starts Markdown. A lone YAML comment can still precede the closing fence.
    if (markdownStart < 0 && MARKDOWN_HEADING.test(line)) markdownStart = i;
    if (markdownStart >= 0 && !yamlShaped(line)) break;
  }

  if (closing >= 0) {
    return {
      yaml: lines.slice(opening + 1, closing).join("\n"),
      body: lines.slice(closing + 1).join("\n"),
    };
  }

  let bodyStart = lines.length;
  const shapedEnd = markdownStart >= 0 ? markdownStart : lines.length;
  for (let i = opening + 1; i < shapedEnd; i += 1) {
    if (!yamlShaped(lines[i] ?? "")) {
      bodyStart = i;
      break;
    }
  }
  if (markdownStart >= 0) bodyStart = Math.min(bodyStart, markdownStart);
  return {
    yaml: lines.slice(opening + 1, bodyStart).join("\n"),
    body: lines.slice(bodyStart).join("\n"),
  };
}

// Some models put a display title immediately before the article header.
function headerStart(text: string): string {
  return text.replace(/^#[ \t]+\S[^\n]*\n\s*(?=---[ \t]*\r?\n)/, "");
}

function extractBlock(text: string, maxOpening = 10): { value: unknown; body: string } | null {
  const start = headerStart(text);
  const lines = start.split(/\r?\n/);
  for (let opening = 0; opening < Math.min(lines.length, maxOpening); opening += 1) {
    if (MARKDOWN_HEADING.test(lines[opening] ?? "")) break;
    if (!openingLooksLikeFrontmatter(lines, opening)) continue;
    const { yaml, body } = consumeBlock(lines, opening);
    if (start !== text) {
      const keys = yaml.split("\n").map(yamlKey);
      if (!["slug", "title", "summary"].every((key) => keys.includes(key))) return null;
    }
    let value: unknown = null;
    try {
      value = parseYaml(yaml) ?? null;
    } catch {
      value = null;
    }
    return { value, body };
  }
  return null;
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Extract model-supplied frontmatter, stripping malformed, unclosed, duplicated, or slightly wrapped blocks. */
export function splitModelFrontmatter(text: string): { frontmatter: Record<string, unknown>; body: string } {
  let remaining = stripMarkdownFence(text).replace(/^\uFEFF/, "").trimStart();
  let merged: Record<string, unknown> | null = null;
  for (let i = 0; i < 8; i += 1) {
    const block = extractBlock(remaining);
    if (!block) break;
    if (plainObject(block.value)) {
      if (!merged) merged = { ...block.value };
      else {
        for (const [key, value] of Object.entries(block.value)) {
          if (!(key in merged)) merged[key] = value;
        }
      }
    }
    remaining = block.body.trimStart();
  }
  return { frontmatter: merged ?? {}, body: remaining };
}

/** True when the start of a markdown body still contains a YAML-frontmatter-like block. */
export function hasFrontmatterLikeBlockAtStart(text: string): boolean {
  return extractBlock(text.replace(/^\uFEFF/, "").trimStart()) !== null;
}

/** Stored articles require a clear body boundary. Preserve Markdown bytes, including line endings. */
export function leakedHeader(body: string) {
  const start = headerStart(body.trimStart());
  const block = extractBlock(start, 1);
  if (!block || !plainObject(block.value)) return;
  const { slug, title, summary } = block.value;
  if (Object.keys(block.value).some((key) => !FRONTMATTER_KEYS.has(key)) ||
      typeof slug !== "string" || !slug.trim() || typeof title !== "string" || !title.trim() ||
      typeof summary !== "string" || !summary.trim()) return;
  const heading = start.search(/^#{1,6}[ \t]+\S/m);
  if (heading < 0 || start.slice(heading).replace(/\r\n/g, "\n") !== block.body.trimStart()) return;
  return { slug, title, summary, body: start.slice(heading) };
}
