export const MERMAID_MAX_SIZE = 4000;

export function mermaidTitle(source: string): string | undefined {
  return /^[ \t]*accTitle:[ \t]*(\S[^\r\n]*)$/im.exec(source)?.[1]?.trim();
}

const SEQUENCE_ARROW = String.raw`(?:<<-->>|<<->>|-->>|->>|-->|->|--x|-x|--\)|-\))`;
const SEQUENCE_TEXT_LINE = new RegExp(
  String.raw`^([ \t]*(?:\S+\s*` + SEQUENCE_ARROW + String.raw`\s*\S+|note\s+over\s+\S+(?:\s*,\s*\S+)?|note\s+(?:left|right)\s+of\s+\S+)\s*:\s*)([^\r\n]*)$`,
  "gim",
);

function escapeSequenceSemicolons(source: string): string {
  if (!/^sequenceDiagram[ \t]*\r?\n/.test(source)) return source;
  const separator = new RegExp(String.raw`;(?![ \t]*$|[ \t]*\S+\s*` + SEQUENCE_ARROW + String.raw`\s*\S+\s*:)`, "g");
  return source.replace(SEQUENCE_TEXT_LINE, (_line, prefix: string, text: string) => prefix + text.replace(separator, "#59;"));
}

export function prepareMermaid(source: string): string | null {
  // shortcut: escape simple Type<T> labels, extend if nested generic labels are needed.
  const prepared = escapeSequenceSemicolons(source.trim()).replace(/(\b[A-Za-z_$][\w.$]*)<([A-Z][\w.]*)>/g, "$1#60;$2#62;");
  const withoutBreaks = prepared.replace(/<br[ \t]*\/?>/gi, "");
  const supported = /^(?:flowchart[ \t]+(?:TB|TD|BT|RL|LR)|sequenceDiagram|stateDiagram-v2|erDiagram|classDiagram|mindmap|timeline)[ \t]*\r?\n/.test(prepared);
  const unsafe = /%%\s*\{|(?<!<)<\/?[a-z][^>]*>|(?:^|\n)\s*(?:click|links?|style|classDef|linkStyle)\s|\b(?:img|icon)\s*:|url\s*\(/i.test(withoutBreaks);
  if (!supported || unsafe || prepared.length > MERMAID_MAX_SIZE) return null;
  // Mermaid treats accTitle as a second mind map root. KS keeps the original title for the caption.
  if (prepared.startsWith("mindmap")) {
    if (/::icon\s*\(/i.test(prepared)) return null;
    return prepared.replace(/^[ \t]*accTitle:[^\n]*\n?/gim, "");
  }
  return prepared;
}
