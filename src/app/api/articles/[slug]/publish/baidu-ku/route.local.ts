import { z } from "zod";
import { publishIdempotencyKey, resolveUuapUsername, type KuPublishPayload } from "../../../../../../lib/export/server";
import { ApiError, assertMutation, jsonError, parseJson } from "../../../../../../lib/server/api";
import { ArticleStore } from "../../../../../../lib/store/articles";
import { QueueStore } from "../../../../../../lib/store/queue";
import { StateStore } from "../../../../../../lib/store/state";

const schema = z.object({
  mode: z.enum(["update", "create"]),
  docId: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  repoId: z.string().min(1).optional(),
  parentDocId: z.string().min(1).optional(),
  username: z.string().optional(),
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
    if (input.mode === "update" && !input.docId) throw new ApiError(400, "更新发布缺少 docId");
    if (input.mode === "create" && !input.title) throw new ApiError(400, "创建发布缺少标题");
    const settings = new StateStore().getPublishSettings();
    const username = resolveUuapUsername(settings, input.username);
    if (!username) throw new ApiError(400, "未检测到本机 UUAP 账号，请填写 UUAP username");
    const payload = { ...input, username, slug } as KuPublishPayload;
    const { job, deduplicated } = new QueueStore().enqueueJob({
      type: "publish_baidu_ku",
      payload,
      profileId: "ku-publish-default",
      idempotencyKey: publishIdempotencyKey(payload),
    });
    return Response.json({ job, deduplicated }, { status: deduplicated ? 200 : 202 });
  } catch (error) { return jsonError(error); }
}
