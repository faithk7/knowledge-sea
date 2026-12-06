export const MERMAID_MAX_SIZE = 4000;

export function mermaidTitle(source: string): string | undefined {
  return /^[ \t]*accTitle:[ \t]*(\S[^\r\n]*)$/im.exec(source)?.[1]?.trim();
}

export function isAllowedMermaid(source: string): boolean {
  return source.length <= MERMAID_MAX_SIZE &&
    /^(?:flowchart[ \t]+(?:TB|TD|BT|RL|LR)|sequenceDiagram|stateDiagram-v2|erDiagram)[ \t]*\r?\n/.test(source) &&
    !/%%\s*\{|<\/?[a-z][^>]*>|(?:^|\n)\s*(?:click|links?|style|classDef|linkStyle)\s|\b(?:img|icon)\s*:|url\s*\(/i.test(source);
}
