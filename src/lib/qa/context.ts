import type { Article } from "../content/load";
import { extractBlocks, normalizeBlockText } from "../content/blocks";
import type { Note, NoteReply } from "../store/types";

function take(text: string, budget: number): string {
  return text.length <= budget ? text : `${text.slice(0, Math.max(0, budget - 20))}\n……（已裁剪）`;
}

/** 按优先级组装问答上下文；用户问题与线程历史永远不截断。 */
export function buildQuestionContext(input: {
  article: Article;
  note: Note;
  replies: NoteReply[];
  budgetChars: number;
}): string {
  const { article, note, replies, budgetChars } = input;
  const blocks = extractBlocks(article.markdown);
  const quote = note.quoteExact ?? (note.quoteRaw ? normalizeBlockText(note.quoteRaw) : null);
  const exactCandidates = quote ? blocks.filter((b) => b.text.includes(quote)) : [];
  let anchored: (typeof blocks)[number] | null = null;
  if (quote) {
    const contextual = exactCandidates.find((b) => {
      const index = b.text.indexOf(quote);
      return (!note.quotePrefix || b.text.slice(Math.max(0, index - 32), index).endsWith(note.quotePrefix.slice(-32))) &&
        (!note.quoteSuffix || b.text.slice(index + quote.length, index + quote.length + 32).startsWith(note.quoteSuffix.slice(0, 32)));
    });
    anchored = contextual ?? exactCandidates.find((b) => b.id === note.blockId) ?? exactCandidates[0] ?? null;
  } else if (note.blockId) {
    anchored = blocks.find((b) => b.id === note.blockId) ?? null;
  }
  const thread = [
    `问题：${note.body}`,
    ...replies.map((r) => `${r.author === "user" ? "用户追问" : "已有回答"}：${r.body}`),
  ].join("\n\n");
  const fixed = `# 用户问题与线程（完整保留）\n${thread}\n\n`;
  let remaining = Math.max(0, budgetChars - fixed.length);
  const parts = [fixed];

  const add = (title: string, body: string, prioritySize = body.length) => {
    const header = `\n# ${title}\n`;
    const bodyBudget = Math.min(remaining - header.length - 1, prioritySize);
    if (!body || bodyBudget <= 0) return;
    const chunk = `${header}${take(body, bodyBudget)}\n`;
    parts.push(chunk);
    remaining = Math.max(0, remaining - chunk.length);
  };

  const noteQuote = note.quoteRaw ?? note.quoteExact ?? "";
  const quoteMeta = `片段类型：${note.snippetKind ?? "未标记"}\n语言：${note.snippetLanguage ?? "无"}\n锚定章节：${note.anchorSection ?? anchored?.section ?? "未知"}\n引用片段：\n${noteQuote}`;
  if (anchored) {
    add("锚定片段与所属章节", `章节：${anchored.section ?? "未分节"}\n锚定内容：${anchored.text}\n${quoteMeta}`);
  } else if (noteQuote) {
    add("历史引用片段（未锚定）", `注意：该引用片段来自文章先前版本，当前正文未找到精确匹配，请直接基于该片段本身与笔记作答，不要假设它仍存在于当前正文。\n${quoteMeta}`);
  }
  add(
    "文章元数据",
    `标题：${article.title}\n摘要：${article.summary}\n主题：${article.topics.join(", ")}\n标签：${article.tags.join(", ")}\n关联仓库：${(article.source?.repos ?? []).join(", ") || "无"}`,
  );
  if ((article.source?.repos ?? []).length > 0) add("DeepWiki 提示", `可使用 DeepWiki MCP 查询这些仓库：${article.source?.repos.join(", ")}`);
  add("文章正文（按预算裁剪）", article.markdown);
  return parts.join("\n");
}
