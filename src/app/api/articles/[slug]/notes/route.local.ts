import { z } from "zod";
import { extractBlocks } from "../../../../../lib/content/blocks";
import { assertMutation, jsonError, parseJson } from "../../../../../lib/server/api";
import { ArticleStore } from "../../../../../lib/store/articles";
import { StateStore } from "../../../../../lib/store/state";

const schema = z.object({
  kind: z.enum(["note", "question"]),
  body: z.string().trim().min(1).max(10000),
  blockId: z.string().optional(),
  quoteExact: z.string().trim().min(1).max(2000).optional(),
  quotePrefix: z.string().optional(),
  quoteSuffix: z.string().optional(),
  quoteRaw: z.string().max(20000).optional().transform((value) => value === "" ? undefined : value),
  snippetKind: z.enum(["paragraph", "heading", "code", "quote", "list-item", "table"]).optional(),
  snippetLanguage: z.string().max(40).regex(/^[a-z0-9_+-]+$/i).transform((value) => value.toLowerCase()).optional(),
  blockIndex: z.number().int().min(0).optional(),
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
    const blocks = extractBlocks(article.markdown);
    const block = input.blockId ? blocks.find((b) => b.id === input.blockId) : undefined;
    if (input.blockId && !block && !input.quoteExact && !input.quoteRaw) {
      return Response.json({ error: "blockId 在当前文章中不存在，且缺少可迁移的引用文本" }, { status: 400 });
    }
    const anchorArticleUpdatedAt = article.updatedAt ?? article.publishedAt;
    const note = new StateStore().createNote({
      slug,
      ...input,
      blockId: input.blockId ?? null,
      blockIndex: input.blockIndex ?? (block ? blocks.indexOf(block) : undefined),
      anchorSection: block?.section ?? null,
      anchorArticleUpdatedAt: input.blockId ? anchorArticleUpdatedAt : null,
    });
    return Response.json({ note }, { status: 201 });
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status) return Response.json({ error: (error as Error).message }, { status });
    return jsonError(error);
  }
}
