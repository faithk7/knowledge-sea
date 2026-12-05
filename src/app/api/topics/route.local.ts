import { createHash } from "node:crypto";
import { z } from "zod";
import { getProfile, loadProfiles } from "../../../lib/harness/profiles";
import { assertMutation, jsonError, parseJson } from "../../../lib/server/api";
import { QueueStore } from "../../../lib/store/queue";
import { StateStore } from "../../../lib/store/state";
import { taxonomySummary } from "../../../lib/store/publish";

const schema = z.object({
  title: z.string().trim().min(1).max(160),
  prompt: z.string().trim().min(1).max(20000),
  repos: z.array(z.string().url()).max(5).default([]),
  profileId: z.string().default("deep-research-default"),
  suggestedTopics: z.array(z.string()).max(3).default([]),
  suggestedTags: z.array(z.string()).max(5).default([]),
  enqueue: z.boolean().default(true),
});

export async function GET() {
  try {
    const state = new StateStore();
    const topics = state.listTopics();
    const jobs = new QueueStore().listJobs(200);
    return Response.json({ topics, jobs });
  } catch (error) { return jsonError(error); }
}

export async function POST(request: Request) {
  try {
    assertMutation(request);
    const input = await parseJson(request, schema);
    getProfile(input.profileId);
    const taxonomy = taxonomySummary();
    const validTopics = new Set(taxonomy.topics.map((t) => t.id));
    const validTags = new Set(taxonomy.tags.map((t) => t.id));
    const badTopic = input.suggestedTopics.find((id) => !validTopics.has(id));
    const badTag = input.suggestedTags.find((id) => !validTags.has(id));
    const badRepo = input.repos.find((url) => {
      try { return new URL(url).hostname.toLowerCase() !== "github.com"; }
      catch { return true; }
    });
    if (badRepo) return Response.json({ error: `关联仓库必须是 GitHub URL：${badRepo}` }, { status: 400 });
    if (badTopic) return Response.json({ error: `建议主题「${badTopic}」不存在` }, { status: 400 });
    if (badTag) return Response.json({ error: `建议标签「${badTag}」不存在` }, { status: 400 });
    const state = new StateStore();
    const queue = new QueueStore();
    const key = createHash("sha256").update(`generate:${JSON.stringify(input)}`).digest("hex");
    const active = input.enqueue ? queue.findActiveByIdempotency(key) : null;
    if (active) {
      const payload = JSON.parse(active.payloadJson) as { topicId?: string };
      return Response.json({ topic: payload.topicId ? state.getTopic(payload.topicId) : null, job: active, deduplicated: true });
    }
    const topic = state.createTopic({ ...input, status: input.enqueue ? "queued" : "backlog" });
    if (!input.enqueue) return Response.json({ topic: state.getTopic(topic.id), job: null }, { status: 201 });
    const { job } = queue.enqueueJob({
      type: "generate_article",
      payload: { topicId: topic.id, ...input },
      profileId: input.profileId,
      idempotencyKey: key,
    });
    state.updateTopic(topic.id, { latestJobId: job.id });
    return Response.json({ topic: state.getTopic(topic.id), job }, { status: 202 });
  } catch (error) { return jsonError(error); }
}
