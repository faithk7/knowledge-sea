import { listExportTargets } from "../../../lib/export/registry";
import { kuCapabilities } from "../../../lib/export/server";
import { jsonError } from "../../../lib/server/api";
import { StateStore } from "../../../lib/store/state";

export async function GET() {
  try {
    const capabilities = await kuCapabilities(new StateStore().getPublishSettings());
    return Response.json({ targets: listExportTargets(), capabilities });
  } catch (error) { return jsonError(error); }
}
