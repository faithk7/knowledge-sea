import { z } from "zod";
import { assertMutation, jsonError, parseJson } from "../../../../../lib/server/api";
import { StateStore } from "../../../../../lib/store/state";

const schema = z.object({ body: z.string().trim().min(1).max(10000) });

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    assertMutation(request);
    const { id } = await params;
    const input = await parseJson(request, schema);
    const state = new StateStore();
    if (!state.getNote(id)) return Response.json({ error: "笔记不存在" }, { status: 404 });
    const reply = state.addReply({ noteId: id, author: "user", body: input.body });
    return Response.json({ reply }, { status: 201 });
  } catch (error) { return jsonError(error); }
}
