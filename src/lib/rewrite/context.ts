import type { Article } from "../content/load";
import { extractBlocks, normalizeBlockText } from "../content/blocks";
import type { Note, NoteReply } from "../store/types";

function take(text: string, budget: number): string {
  if (text.length <= budget) return text;
  const suffix = "\n……（已裁剪）";
  if (budget <= suffix.length) return text.slice(0, Math.max(0, budget));
  return `${text.slice(0, budget - suffix.length)}${suffix}`;
}

function resolveAnchor(article: Article, note: Note) {
  const blocks = extractBlocks(article.markdown);
  const quote = note.quoteExact ?? (note.quoteRaw ? normalizeBlockText(note.quoteRaw) : null);
  if (!quote) return blocks.find((b) => b.id === note.blockId) ?? null;
  const exactCandidates = blocks.filter((b) => b.text.includes(quote));
  return exactCandidates.find((b) => {
    const index = b.text.indexOf(quote);
    return (!note.quotePrefix || b.text.slice(Math.max(0, index - 32), index).endsWith(note.quotePrefix.slice(-32))) &&
      (!note.quoteSuffix || b.text.slice(index + quote.length, index + quote.length + 32).startsWith(note.quoteSuffix.slice(0, 32)));
  }) ?? exactCandidates.find((b) => b.id === note.blockId) ?? exactCandidates[0] ?? null;
}

export const defaultRewriteGuidance =
  "请在不改变文章核心事实与结构的前提下，吸收下列笔记与问答中的澄清、补充和批评，重写出更准确、更易读、图解与代码证据更充分的版本；同时检查并完善文末「## 参考来源」，按「### 目标仓库与核心源码」「### 相关高星 GitHub 仓库」「### 相关深度文章与官方资料」三分组补充经检索核验的高星仓库与深度资料（保留已有核验引用，严禁虚构链接，并同步至 frontmatter 的 source.references）。";

/** 组装改写上下文；改写指令与基础改写指引完整保留，正文在剩余预算内裁剪。 */
export function buildRewriteContext(input: {
  article: Article;
  instruction: string;
  notes: Note[];
  replies: NoteReply[];
  budgetChars: number;
  useDeepWiki: boolean;
  includeReplies?: boolean;
}): string {
  const { article, notes, replies, budgetChars, useDeepWiki } = input;
  const userInstruction = input.instruction.trim();
  const instruction = userInstruction || defaultRewriteGuidance;
  const includeReplies = input.includeReplies ?? true;
  const fixed = `# 改写指令（完整保留）\n${instruction}`;
  const trailingGuidance = userInstruction && userInstruction !== defaultRewriteGuidance
    ? `\n\n# 基础改写指引（始终遵守）\n${defaultRewriteGuidance}`
    : "";
  let remaining = Math.max(0, budgetChars - fixed.length - trailingGuidance.length);
  const parts = [fixed];

  const add = (title: string, body: string, prioritySize = body.length) => {
    const header = `\n\n# ${title}\n`;
    const bodyBudget = Math.min(remaining - header.length, prioritySize);
    if (!body || bodyBudget <= 0) return;
    const chunk = `${header}${take(body, bodyBudget)}`;
    parts.push(chunk);
    remaining = Math.max(0, remaining - chunk.length);
  };

  if (notes.length > 0) {
    const repliesByNote = new Map<string, NoteReply[]>();
    if (includeReplies) {
      for (const reply of replies) repliesByNote.set(reply.noteId, [...(repliesByNote.get(reply.noteId) ?? []), reply]);
    }
    const groups = new Map<string, string[]>();
    for (const note of notes) {
      const anchored = resolveAnchor(article, note);
      const section = anchored?.section ?? "未分节";
      const lines = [
        `- 类型：${note.kind === "question" ? "问题" : "笔记"}；状态：${note.status}`,
        (note.quoteRaw ?? note.quoteExact) ? `  引用摘录：${note.quoteRaw ?? note.quoteExact}` : "",
        `  用户${note.kind === "question" ? "问题" : "笔记"}：${note.body}`,
      ].filter(Boolean);
      for (const reply of repliesByNote.get(note.id) ?? []) {
        lines.push(`  ${reply.author === "user" ? "用户追问" : "已有回答"}：${reply.body}`);
      }
      groups.set(section, [...(groups.get(section) ?? []), lines.join("\n")]);
    }
    const grouped = [...groups.entries()].map(([section, items]) => `## ${section}\n${items.join("\n\n")}`).join("\n\n");
    add("纳入的笔记与问答（按锚定章节分组）", grouped);
  }

  add(
    "原文元数据",
    [
      `slug：${article.slug}`,
      `title：${article.title}`,
      `summary：${article.summary}`,
      `topics：${article.topics.join(", ")}`,
      `tags：${article.tags.join(", ")}`,
      `published_at：${article.publishedAt}`,
      `source.repos：${(article.source?.repos ?? []).join(", ") || "无"}`,
      `source.references：${(article.source?.references ?? []).join(", ") || "无"}`,
    ].join("\n"),
  );
  if (useDeepWiki && (article.source?.repos ?? []).length > 0) {
    add("DeepWiki 提示", `可使用 DeepWiki MCP 查询这些仓库以核对源码事实：${article.source?.repos.join(", ")}`);
  }
  add("原文完整 Markdown（按剩余预算裁剪）", article.markdown);
  if (trailingGuidance) parts.push(trailingGuidance);
  return parts.join("");
}
