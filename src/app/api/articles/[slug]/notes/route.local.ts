import { z } from "zod";
import { extractBlocks } from "../../../../../lib/content/blocks";
import { assertMutation, jsonError, parseJson } from "../../../../../lib/server/api";
import { ArticleStore } from "../../../../../lib/store/articles";
import { StateStore } from "../../../../../lib/store/state";

const schema = z.object({
  kind: z.enum(["note", "question"]),
  body: z.string().trim().min(1).max(10000),
  blockId: z.string().optional(),
  quoteExact: z.string().optional(),
  quotePrefix: z.string().optional(),
  quoteSuffix: z.string().optional(),
});

async function load(slug: string) {
  const article = await new ArticleStore().getArticle(slug);
  if (!article) throw Object.assign(new Error("文章不存在"), { status: 404 });
  return article;
}

export async function GET(_request: Request, { params }: { params: Promise<{ slug: string }> }) {
  try {
    const { slug } = await params;
    const state = new StateStore();
    const notes = state.listNotes(slug);
    const replies = state.listReplies(notes.map((n) => n.id));
    const article = await new ArticleStore().getArticle(slug);
    return Response.json({ notes, replies, repos: article?.source?.repos ?? [] });
  } catch (error) { return jsonError(error); }
}

export async function POST(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  try {
    assertMutation(request);
    const { slug } = await params;
    const input = await parseJson(request, schema);
    const article = await load(slug);
    if (input.blockId && !extractBlocks(article.markdown).some((b) => b.id === input.blockId)) {
      return Response.json({ error: "blockId 在当前文章中不存在" }, { status: 400 });
    }
    const note = new StateStore().createNote({ slug, ...input });
    return Response.json({ note }, { status: 201 });
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status) return Response.json({ error: (error as Error).message }, { status });
    return jsonError(error);
  }
}
