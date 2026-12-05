import type { Article } from "../content/load";
import { extractBlocks } from "../content/blocks";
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
  const exactCandidates = note.quoteExact ? blocks.filter((b) => b.text.includes(note.quoteExact!)) : [];
  const anchored =
    blocks.find((b) => b.id === note.blockId && (!note.quoteExact || b.text.includes(note.quoteExact))) ??
    blocks.find((b) => b.id === note.blockId) ??
    exactCandidates.find((b) => {
      const index = b.text.indexOf(note.quoteExact!);
      return (!note.quotePrefix || b.text.slice(Math.max(0, index - 32), index).endsWith(note.quotePrefix.slice(-32))) &&
        (!note.quoteSuffix || b.text.slice(index + note.quoteExact!.length, index + note.quoteExact!.length + 32).startsWith(note.quoteSuffix.slice(0, 32)));
    }) ??
    exactCandidates[0] ??
    null;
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

  if (anchored) add("锚定片段与所属章节", `章节：${anchored.section ?? "未分节"}\n锚定内容：${anchored.text}\n引用：${note.quoteExact ?? ""}`);
  add(
    "文章元数据",
    `标题：${article.title}\n摘要：${article.summary}\n主题：${article.topics.join(", ")}\n标签：${article.tags.join(", ")}\n关联仓库：${(article.source?.repos ?? []).join(", ") || "无"}`,
  );
  if ((article.source?.repos ?? []).length > 0) add("DeepWiki 提示", `可使用 DeepWiki MCP 查询这些仓库：${article.source?.repos.join(", ")}`);
  add("文章正文（按预算裁剪）", article.markdown);
  return parts.join("\n");
}
