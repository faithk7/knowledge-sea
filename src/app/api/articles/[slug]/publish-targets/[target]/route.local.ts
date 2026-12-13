import { z } from "zod";
import { assertMutation, jsonError, parseJson } from "../../../../../../lib/server/api";
import { StateStore } from "../../../../../../lib/store/state";

const schema = z.object({
  remoteId: z.string().min(1),
  remoteUrl: z.string().optional().nullable(),
  repoId: z.string().optional().nullable(),
  parentDocId: z.string().optional().nullable(),
});

export async function PUT(request: Request, { params }: { params: Promise<{ slug: string; target: string }> }) {
  try {
    assertMutation(request);
    const { slug, target } = await params;
    const input = await parseJson(request, schema);
    const record = new StateStore().upsertPublishTarget({ slug, target, ...input });
    return Response.json({ target: record });
  } catch (error) { return jsonError(error); }
}
