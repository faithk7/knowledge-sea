export const MERMAID_MAX_SIZE = 4000;

export type MermaidValidationResult =
  | { ok: true; source: string }
  | { ok: false; code: string; reason: string };

export function mermaidTitle(source: string): string | undefined {
  return /^[ \t]*accTitle:[ \t]*(\S[^\r\n]*)$/im.exec(source)?.[1]?.trim();
}

const SEQUENCE_ARROW = String.raw`(?:<<-->>|<<->>|-->>|->>|-->|->|--x|-x|--\)|-\))`;
const SEQUENCE_TEXT_LINE = new RegExp(
  String.raw`^([ \t]*(?:\S+\s*` + SEQUENCE_ARROW + String.raw`\s*\S+|note\s+over\s+\S+(?:\s*,\s*\S+)?|note\s+(?:left|right)\s+of\s+\S+)\s*:\s*)([^\r\n]*)$`,
  "gim",
);
const GENERICS =
  /(\b[A-Za-z_$][\w.$]*)<([A-Z][\w.]*|[A-Za-z_$][\w.]*[ \t]*,[ \t]*[A-Za-z_$][\w.]*|(?:string|number|boolean|void|unknown|any|never|null|undefined|object|u\d+|i\d+|f\d+|usize|isize|bool|str|char))>/g;
const SUPPORTED_HEADER =
  /^(?:flowchart[ \t]+(?:TB|TD|BT|RL|LR)|sequenceDiagram|stateDiagram-v2|erDiagram|classDiagram|mindmap|timeline)[ \t]*\r?\n/;
const DIRECTIVE = /%%\s*\{/;
const COMMANDS = /(?:^|\n)[ \t]*(?:click|links?|style|classDef|linkStyle)[ \t]/im;
const ICON_DIRECTIVE = /::icon\s*\(/i;
const EMBEDDED_ATTR = /@\{[^}]*\b(?:img|icon)\s*:/i;
const EMBEDDED_URL = /\burl\s*\(/i;
const UNSAFE_HTML = /(?<!<)<\/?[a-z][^>\r\n]*>/i;

function shortSnippet(raw: string): string {
  const compact = raw.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  return compact.length > 40 ? `${compact.slice(0, 40)}...` : compact;
}

function escapeSequenceSemicolons(source: string): string {
  if (!/^sequenceDiagram[ \t]*\r?\n/.test(source)) return source;
  const separator = new RegExp(String.raw`;(?![ \t]*$|[ \t]*\S+\s*` + SEQUENCE_ARROW + String.raw`\s*\S+\s*:)`, "g");
  return source.replace(SEQUENCE_TEXT_LINE, (_line, prefix: string, text: string) => prefix + text.replace(separator, "#59;"));
}

export function validateMermaid(source: string): MermaidValidationResult {
  const prepared = escapeSequenceSemicolons(source.trim()).replace(GENERICS, "$1#60;$2#62;");
  if (!SUPPORTED_HEADER.test(prepared)) {
    const firstLine = prepared.split(/\r?\n/, 1)[0] ?? "";
    return {
      ok: false,
      code: "unsupported_header",
      reason: `不支持的 Mermaid 图表头「${shortSnippet(firstLine)}」，仅支持 flowchart TB/TD/BT/RL/LR、sequenceDiagram、stateDiagram-v2、erDiagram、classDiagram、mindmap 或 timeline`,
    };
  }
  if (prepared.length > MERMAID_MAX_SIZE) {
    return {
      ok: false,
      code: "too_long",
      reason: `Mermaid 源码长度 ${prepared.length} 超过上限 ${MERMAID_MAX_SIZE}`,
    };
  }
  const directiveHit = DIRECTIVE.exec(prepared);
  if (directiveHit) {
    return {
      ok: false,
      code: "directive",
      reason: `不允许 Mermaid 配置指令（${shortSnippet(directiveHit[0])}）`,
    };
  }
  const isOutlineDiagram = prepared.startsWith("mindmap") || prepared.startsWith("timeline");
  if (!isOutlineDiagram) {
    const commandHit = COMMANDS.exec(prepared);
    if (commandHit) {
      return {
        ok: false,
        code: "command",
        reason: `不允许 Mermaid 交互或样式指令（${shortSnippet(commandHit[0])}）`,
      };
    }
  }
  const withoutBreaks = prepared.replace(/<br[ \t]*\/?>/gi, "");
  const iconHit = ICON_DIRECTIVE.exec(withoutBreaks);
  if (iconHit) {
    return {
      ok: false,
      code: "icon_directive",
      reason: `不允许 Mermaid icon 指令（${shortSnippet(iconHit[0])}）`,
    };
  }
  const attrHit = EMBEDDED_ATTR.exec(withoutBreaks);
  if (attrHit) {
    return {
      ok: false,
      code: "embedded_attr",
      reason: `不允许 Mermaid 节点内嵌 img/icon 属性（${shortSnippet(attrHit[0])}）`,
    };
  }
  const urlHit = EMBEDDED_URL.exec(withoutBreaks);
  if (urlHit) {
    return {
      ok: false,
      code: "embedded_url",
      reason: `不允许 Mermaid 内嵌 url(...) 引用（${shortSnippet(urlHit[0])}）`,
    };
  }
  const htmlHit = UNSAFE_HTML.exec(withoutBreaks);
  if (htmlHit) {
    return {
      ok: false,
      code: "unsafe_html",
      reason: `不允许原始 HTML 标签（${shortSnippet(htmlHit[0])}），换行请使用 <br/>`,
    };
  }
  // Mermaid treats accTitle as a second mind map root. KS keeps the original title for the caption.
  if (prepared.startsWith("mindmap")) {
    return { ok: true, source: prepared.replace(/^[ \t]*accTitle:[^\n]*\n?/gim, "") };
  }
  return { ok: true, source: prepared };
}

export function prepareMermaid(source: string): string | null {
  const result = validateMermaid(source);
  return result.ok ? result.source : null;
}
