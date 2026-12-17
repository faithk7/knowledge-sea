import { z } from "zod";
import { prepareXArticleDocument } from "../../../../../../../lib/export/server";
import { assertMutation, jsonError, parseJson } from "../../../../../../../lib/server/api";

const schema = z.object({ slug: z.string().min(1).optional() });

export async function POST(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  try {
    assertMutation(request);
    const { slug } = await params;
    await parseJson(request, schema);
    return Response.json(await prepareXArticleDocument(slug));
  } catch (error) { return jsonError(error); }
}
