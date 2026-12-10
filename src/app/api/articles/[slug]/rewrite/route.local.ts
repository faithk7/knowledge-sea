import { z } from "zod";
import { getProfile } from "../../../../../lib/harness/profiles";
import { ApiError, assertMutation, jsonError, parseJson } from "../../../../../lib/server/api";
import { ArticleStore } from "../../../../../lib/store/articles";
import { QueueStore } from "../../../../../lib/store/queue";
import { StateStore } from "../../../../../lib/store/state";

const schema = z.object({
  instruction: z.string().trim().max(20000).default(""),
  noteIds: z.array(z.string().min(1)).max(100).default([]),
  includeReplies: z.boolean().default(true),
  useDeepWiki: z.boolean().default(true),
  markNotesResolved: z.boolean().default(false),
  clearNotes: z.boolean().default(false),
  profileId: z.string().trim().min(1).default("deep-research-default"),
});

const keyFor = (slug: string) => `rewrite-in-place:${slug}`;

export async function GET(_request: Request, { params }: { params: Promise<{ slug: string }> }) {
  try {
    const { slug } = await params;
    const job = new QueueStore().findActiveByIdempotency(keyFor(slug));
    return Response.json({ job });
  } catch (error) { return jsonError(error); }
}

export async function POST(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  try {
    assertMutation(request);
    const { slug } = await params;
    const input = await parseJson(request, schema);
    if (!new ArticleStore().hasPublishedArticle(slug)) throw new ApiError(404, "文章不存在或未发布");
    try {
      getProfile(input.profileId);
    } catch (error) {
      throw new ApiError(400, error instanceof Error ? error.message : "未知 Harness Profile");
    }
    const state = new StateStore();
    const validNoteIds = [...new Set(input.noteIds)].filter((id) => state.getNote(id)?.slug === slug);
    if (!input.instruction && input.noteIds.length > 0 && validNoteIds.length === 0) {
      throw new ApiError(400, "所选笔记或问答不可用，请重新选择或取消选择");
    }
    const { job, deduplicated } = new QueueStore(state.db).enqueueJob({
      type: "rewrite_article",
      payload: {
        slug,
        instruction: input.instruction,
        noteIds: validNoteIds,
        includeReplies: input.includeReplies,
        useDeepWiki: input.useDeepWiki,
        markNotesResolved: input.markNotesResolved,
        clearNotes: input.clearNotes,
      },
      profileId: input.profileId,
      idempotencyKey: keyFor(slug),
    });
    return Response.json({ job, deduplicated }, { status: deduplicated ? 200 : 202 });
  } catch (error) { return jsonError(error); }
}
