import { z } from "zod";
import { runKuPreflight, type KuPublishPayload } from "../../../../../../../lib/export/server";
import { assertMutation, jsonError, parseJson } from "../../../../../../../lib/server/api";
import { ArticleStore } from "../../../../../../../lib/store/articles";
import { StateStore } from "../../../../../../../lib/store/state";
import { ApiError } from "../../../../../../../lib/server/api";

const schema = z.object({
  mode: z.enum(["update", "create"]),
  docId: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  repoId: z.string().min(1).optional(),
  parentDocId: z.string().min(1).optional(),
  username: z.string().default(""),
  notes: z.array(z.any()).optional(),
  noteIds: z.array(z.string()).optional(),
  includeNotes: z.boolean().optional(),
  includeReplies: z.boolean().optional(),
  confirmDiagramOverwrite: z.boolean().optional(),
  reuseExistingImages: z.boolean().optional(),
  kuBinPath: z.string().optional(),
});

export async function POST(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  try {
    assertMutation(request);
    const { slug } = await params;
    const input = await parseJson(request, schema);
    if (!new ArticleStore().hasPublishedArticle(slug)) throw new ApiError(404, "文章不存在或未发布");
    const result = await runKuPreflight(process.cwd(), new StateStore(), { ...input, slug } as KuPublishPayload);
    return Response.json(result);
  } catch (error) { return jsonError(error); }
}
