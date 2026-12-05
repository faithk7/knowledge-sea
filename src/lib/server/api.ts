import { z } from "zod";

export async function parseJson<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new ApiError(400, "请求体必须是 JSON");
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new ApiError(400, parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("；"));
  return parsed.data;
}

export function assertMutation(request: Request): void {
  if (request.headers.get("x-knowledge-sea-mutation") !== "1") throw new ApiError(403, "缺少本地变更请求头");
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function jsonError(error: unknown) {
  if (error instanceof ApiError) return Response.json({ error: error.message }, { status: error.status });
  return Response.json({ error: error instanceof Error ? error.message : "服务器错误" }, { status: 500 });
}
