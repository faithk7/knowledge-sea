import { jsonError } from "../../../../../lib/server/api";
import { StateStore } from "../../../../../lib/store/state";

export async function GET(_request: Request, { params }: { params: Promise<{ slug: string }> }) {
  try {
    const { slug } = await params;
    return Response.json({ targets: new StateStore().listPublishTargets(slug) });
  } catch (error) { return jsonError(error); }
}
