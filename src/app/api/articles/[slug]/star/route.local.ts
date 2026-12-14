import { z } from "zod";
import { assertMutation, jsonError, parseJson } from "../../../../../lib/server/api";
import { ArticleStore } from "../../../../../lib/store/articles";
import { StateStore } from "../../../../../lib/store/state";

const schema = z.object({ starred: z.boolean() });

export async function POST(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  try {
    assertMutation(request);
    const { slug } = await params;
    const input = await parseJson(request, schema);
    if (!new ArticleStore().hasPublishedArticle(slug)) return Response.json({ error: "文章不存在" }, { status: 404 });
    new StateStore().setStarred(slug, input.starred);
    return Response.json({ slug, starred: input.starred });
  } catch (error) { return jsonError(error); }
}
