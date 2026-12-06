export const MERMAID_MAX_SIZE = 4000;

export function mermaidTitle(source: string): string | undefined {
  return /^[ \t]*accTitle:[ \t]*(\S[^\r\n]*)$/im.exec(source)?.[1]?.trim();
}

export function prepareMermaid(source: string): string | null {
  // shortcut: escape simple Type<T> labels, extend if nested generic labels are needed.
  const prepared = source.trim().replace(/(\b[A-Za-z_$][\w.$]*)<([A-Z][\w.]*)>/g, "$1#60;$2#62;");
  const withoutBreaks = prepared.replace(/<br[ \t]*\/?>/gi, "");
  const supported = /^(?:flowchart[ \t]+(?:TB|TD|BT|RL|LR)|sequenceDiagram|stateDiagram-v2|erDiagram)[ \t]*\r?\n/.test(prepared);
  const unsafe = /%%\s*\{|<\/?[a-z][^>]*>|(?:^|\n)\s*(?:click|links?|style|classDef|linkStyle)\s|\b(?:img|icon)\s*:|url\s*\(/i.test(withoutBreaks);
  return supported && !unsafe && prepared.length <= MERMAID_MAX_SIZE ? prepared : null;
}
