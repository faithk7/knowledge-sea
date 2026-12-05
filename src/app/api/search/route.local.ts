import { parseQuery } from "../../../lib/search";
import { jsonError } from "../../../lib/server/api";
import { searchServer } from "../../../lib/store/search";

export async function GET(request: Request) {
  try {
    const query = parseQuery(new URL(request.url).searchParams);
    return Response.json(await searchServer(query));
  } catch (error) { return jsonError(error); }
}
