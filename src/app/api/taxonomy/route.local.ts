import { jsonError } from "../../../lib/server/api";
import { taxonomySummary } from "../../../lib/store/publish";

export async function GET() {
  try { return Response.json(taxonomySummary()); }
  catch (error) { return jsonError(error); }
}
