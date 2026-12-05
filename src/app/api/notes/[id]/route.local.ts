import { z } from "zod";
import { assertMutation, jsonError, parseJson } from "../../../../lib/server/api";
import { StateStore } from "../../../../lib/store/state";

const schema = z.object({ body: z.string().trim().min(1).max(10000).optional(), status: z.enum(["open", "queued", "answered", "resolved"]).optional() });

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    assertMutation(request);
    const input = await parseJson(request, schema);
    const note = new StateStore().updateNote((await params).id, input);
    if (!note) return Response.json({ error: "笔记不存在" }, { status: 404 });
    return Response.json({ note });
  } catch (error) { return jsonError(error); }
}

export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    assertMutation(_request);
    const ok = new StateStore().deleteNote((await params).id);
    return ok ? new Response(null, { status: 204 }) : Response.json({ error: "笔记不存在" }, { status: 404 });
  } catch (error) { return jsonError(error); }
}
