import { z } from "zod";
import { detectKuEnvironment } from "../../../lib/export/server";
import { assertMutation, jsonError, parseJson, ApiError } from "../../../lib/server/api";
import { StateStore } from "../../../lib/store/state";

const schema = z.object({ settings: z.record(z.string(), z.unknown()) });

export async function GET() {
  try {
    const settings = new StateStore().getPublishSettings();
    const detected = await detectKuEnvironment(settings);
    return Response.json({ settings, detected });
  } catch (error) { return jsonError(error); }
}

export async function PUT(request: Request) {
  try {
    assertMutation(request);
    const input = await parseJson(request, schema);
    try {
      return Response.json({ settings: new StateStore().setPublishSettings(input.settings) });
    } catch (error) {
      throw new ApiError(400, error instanceof Error ? error.message : "发布设置无效");
    }
  } catch (error) { return jsonError(error); }
}
