import { jsonError } from "../../../lib/server/api";
import { loadProfiles } from "../../../lib/harness/profiles";

export async function GET() {
  try { return Response.json({ profiles: [...loadProfiles().values()] }); }
  catch (error) { return jsonError(error); }
}
