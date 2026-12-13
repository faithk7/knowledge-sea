import { createHash } from "node:crypto";
import { assertMutation, jsonError } from "../../../../../lib/server/api";
import { QueueStore } from "../../../../../lib/store/queue";
import { StateStore } from "../../../../../lib/store/state";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    assertMutation(request);
    const { id } = await params;
    const state = new StateStore();
    if (!state.getNote(id)) return Response.json({ error: "笔记不存在" }, { status: 404 });
    const key = createHash("sha256").update(`commentary:${id}`).digest("hex");
    const { job, deduplicated } = new QueueStore().enqueueJob({
      type: "answer_question",
      payload: { noteId: id, mode: "code_commentary" },
      profileId: "repo-qa-default",
      idempotencyKey: key,
    });
    state.updateNote(id, { status: "queued" });
    return Response.json({ job, deduplicated }, { status: deduplicated ? 200 : 202 });
  } catch (error) { return jsonError(error); }
}
