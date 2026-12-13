import { extractBlocks } from "../../../../../lib/content/blocks";
import { assertMutation, jsonError } from "../../../../../lib/server/api";
import { ArticleStore } from "../../../../../lib/store/articles";
import { StateStore } from "../../../../../lib/store/state";

function matchesContext(text: string, quote: string, prefix: string | null, suffix: string | null): boolean {
  const index = text.indexOf(quote);
  if (index < 0) return false;
  return (!prefix || text.slice(Math.max(0, index - 32), index).endsWith(prefix.slice(-32)))
    && (!suffix || text.slice(index + quote.length, index + quote.length + 32).startsWith(suffix.slice(0, 32)));
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    assertMutation(request);
    const { id } = await params;
    const state = new StateStore();
    const note = state.getNote(id);
    if (!note) return Response.json({ error: "笔记不存在" }, { status: 404 });
    if (!note.quoteExact) return Response.json({ error: "笔记没有可用于重新锚定的引用文本" }, { status: 409 });
    const article = await new ArticleStore().getArticle(note.slug);
    if (!article) return Response.json({ error: "文章不存在" }, { status: 404 });
    const blocks = extractBlocks(article.markdown);
    let candidates = blocks.filter((block) => block.text.includes(note.quoteExact!));
    if (candidates.length > 1) {
      const contextual = candidates.filter((block) => matchesContext(block.text, note.quoteExact!, note.quotePrefix, note.quoteSuffix));
      if (contextual.length > 0) candidates = contextual;
    }
    if (candidates.length !== 1) {
      return Response.json(
        { error: candidates.length === 0 ? "当前正文中未找到该引用片段" : "当前正文中存在多个匹配片段，无法安全重新锚定" },
        { status: 409 },
      );
    }
    const block = candidates[0]!;
    const updated = state.updateNoteAnchor(id, {
      blockId: block.id,
      blockIndex: blocks.indexOf(block),
      anchorSection: block.section,
      anchorArticleUpdatedAt: article.updatedAt ?? article.publishedAt,
    });
    return Response.json({ note: updated });
  } catch (error) { return jsonError(error); }
}
