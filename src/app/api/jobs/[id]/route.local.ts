import { z } from "zod";
import { assertMutation, jsonError, parseJson } from "../../../../lib/server/api";
import { getProfile } from "../../../../lib/harness/profiles";
import { QueueStore } from "../../../../lib/store/queue";
import { StateStore } from "../../../../lib/store/state";
import { syncJobSideEffects } from "../../../../lib/worker/runner";

const schema = z.object({ action: z.enum(["cancel", "retry", "up", "down", "delete"]), profileId: z.string().optional(), prompt: z.string().trim().min(1).max(20000).optional() });

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const queue = new QueueStore();
  const job = queue.getJob((await params).id);
  if (!job) return Response.json({ error: "任务不存在" }, { status: 404 });
  return Response.json({ job, logs: queue.listLogs(job.id) });
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    assertMutation(request);
    const { id } = await params;
    const input = await parseJson(request, schema);
    const queue = new QueueStore();
    if (input.action === "delete") {
      if (queue.deleteFinishedJob(id)) return Response.json({ deleted: true });
      if (!queue.getJob(id)) return Response.json({ error: "任务不存在" }, { status: 404 });
      return Response.json({ error: "只能删除已结束的任务记录" }, { status: 409 });
    }
    const state = new StateStore();
    let job: ReturnType<QueueStore["getJob"]> = null;
    if (input.action === "retry") {
      const current = queue.getJob(id);
      if (!current) return Response.json({ error: "任务不存在" }, { status: 404 });
      if (input.profileId) getProfile(input.profileId);
      let payloadJson: string | undefined;
      if (input.prompt) {
        if (current.type !== "generate_article") return Response.json({ error: "只有文章生成任务支持修改提示词" }, { status: 400 });
        const payload = JSON.parse(current.payloadJson) as Record<string, unknown>;
        payload.prompt = input.prompt;
        payloadJson = JSON.stringify(payload);
      }
      job = queue.retryJob(id, { profileId: input.profileId, payloadJson });
      const payload = JSON.parse((job ?? current).payloadJson) as { topicId?: string };
      if (job && payload.topicId && (input.prompt || input.profileId)) {
        state.updateTopic(payload.topicId, { ...(input.prompt ? { prompt: input.prompt } : {}), ...(input.profileId ? { profileId: input.profileId } : {}) });
      }
      if (job && job.status === "queued") syncJobSideEffects(state, job, "queued");
    } else {
      job = input.action === "cancel" ? queue.cancelJob(id) : queue.moveJob(id, input.action);
      if (input.action === "cancel" && job && job.status === "cancelled") syncJobSideEffects(state, job, "cancelled");
    }
    if (!job) return Response.json({ error: "任务不存在" }, { status: 404 });
    return Response.json({ job });
  } catch (error) { return jsonError(error); }
}
