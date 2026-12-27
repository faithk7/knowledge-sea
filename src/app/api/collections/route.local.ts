import { z } from "zod";
import { ApiError, assertMutation, jsonError, parseJson } from "../../../lib/server/api";
import { ArticleStore } from "../../../lib/store/articles";
import { StateStore } from "../../../lib/store/state";

const name = z.string().trim().min(1).regex(/^\P{Cc}+$/u).refine((value) => [...value].length <= 80);
const slug = z.string().min(1);

export async function GET() {
  try {
    return Response.json({ collections: new StateStore().collections() });
  } catch (error) { return jsonError(error); }
}

export async function POST(request: Request) {
  try {
    assertMutation(request);
    const input = await parseJson(request, z.object({ name, slug: slug.optional() }));
    if (input.slug && !new ArticleStore().hasPublishedArticle(input.slug)) throw new ApiError(404, "文章不存在");
    if (!new StateStore().createCollection(input.name, input.slug)) throw new ApiError(409, "合集名称已存在");
    return Response.json({ name: input.name }, { status: 201 });
  } catch (error) { return jsonError(error); }
}

export async function PUT(request: Request) {
  try {
    assertMutation(request);
    const input = await parseJson(request, z.object({ name, slug, included: z.boolean() }));
    if (input.included && !new ArticleStore().hasPublishedArticle(input.slug)) throw new ApiError(404, "文章不存在");
    if (!new StateStore().setCollectionArticle(input.name, input.slug, input.included)) throw new ApiError(404, "合集不存在");
    return Response.json({ name: input.name });
  } catch (error) { return jsonError(error); }
}
