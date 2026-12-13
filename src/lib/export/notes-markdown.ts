import type { ExportNote, ExportNoteReply } from "./types";

export type ComposeNotesOptions = {
  includeReplies?: boolean;
  includeSources?: boolean;
};

function sourceText(source: unknown): string | null {
  if (typeof source === "string") return source;
  if (!source || typeof source !== "object") return null;
  const item = source as { title?: unknown; url?: unknown; label?: unknown };
  const label = typeof item.title === "string" ? item.title : typeof item.label === "string" ? item.label : "";
  const url = typeof item.url === "string" ? item.url : "";
  if (label && url) return `[${label}](${url})`;
  return label || url || null;
}

function replySources(reply: ExportNoteReply): string[] {
  if (!Array.isArray(reply.sources)) return [];
  return reply.sources.map(sourceText).filter((item): item is string => Boolean(item));
}

function noteHeading(note: ExportNote, index: number): string {
  const kind = note.kind === "question" ? "问答" : "笔记";
  const unresolved = note.status && note.status !== "resolved" ? "（未解决）" : "";
  return `### ${kind} ${index + 1}${unresolved}`;
}

/** Compose an in-memory export copy; the source article Markdown is never mutated. */
export function composeNotesMarkdown(markdown: string, notes: ExportNote[], options: ComposeNotesOptions = {}): string {
  if (notes.length === 0) return markdown;
  const parts = [markdown.trimEnd(), "", "## 附：笔记与问答", ""];
  notes.forEach((note, index) => {
    parts.push(noteHeading(note, index), "");
    const quote = note.quoteRaw?.trim() || note.quoteExact?.trim();
    if (quote) {
      if (note.quoteRaw?.trim() && note.snippetLanguage) parts.push(`\`\`\`${note.snippetLanguage}\n${quote}\n\`\`\``, "");
      else parts.push(`> ${quote}`, "");
    }
    parts.push(note.body.trim() || "（空笔记）", "");
    if (options.includeReplies) {
      for (const reply of note.replies ?? []) {
        if (reply.author !== "assistant") continue;
        parts.push("**助手回复**", "", reply.body.trim() || "（空回复）", "");
        if (options.includeSources) {
          const sources = replySources(reply);
          if (sources.length > 0) {
            parts.push("参考来源：", "");
            for (const source of sources) parts.push(`- ${source}`);
            parts.push("");
          }
        }
      }
    }
  });
  return `${parts.join("\n").trimEnd()}\n`;
}
