import { assertMutation, jsonError } from "../../../../lib/server/api";
import { deleteArticleBySlug } from "../../../../lib/store/delete-article";

export async function DELETE(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  try {
    assertMutation(request);
    const { slug } = await params;
    const result = await deleteArticleBySlug(slug);
    return Response.json({ deleted: true, ...result });
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status) return Response.json({ error: (error as Error).message }, { status });
    return jsonError(error);
  }
}
