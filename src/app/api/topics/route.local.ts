import { createHash } from "node:crypto";
import { z } from "zod";
import { repoNameFromUrl } from "../../../lib/harness/mcp";
import { getProfile } from "../../../lib/harness/profiles";
import { assertMutation, jsonError, parseJson } from "../../../lib/server/api";
import { QueueStore } from "../../../lib/store/queue";
import { StateStore } from "../../../lib/store/state";
import { taxonomySummary } from "../../../lib/store/publish";

const schema = z.object({
  title: z.string().trim().max(160).default(""),
  prompt: z.string().trim().max(20000).default(""),
  repos: z.array(z.string().trim().min(1)).max(5).default([]),
  profileId: z.string().default("deep-research-default"),
  suggestedTopics: z.array(z.string()).max(3).default([]),
  suggestedTags: z.array(z.string()).max(5).default([]),
  enqueue: z.boolean().default(true),
});

const defaultAnalysisPrompt = `请深入分析所关联的 GitHub 仓库，写一篇面向开发者的技术导读。
1. 用具体场景说明项目解决的问题、目标用户和核心能力。
2. 从入口追踪一条典型请求或数据流，解释核心模块的职责、交互、状态变化与设计取舍。在对应小节用 Mermaid 图帮助读者理解这些关系。
3. 根据仓库文档给出最小上手流程，并说明适用条件、已知限制与采用成本。
4. 结合 DeepWiki 上下文、README、文档与关键源码，给出可核对的链接或文件路径，并标明推断和未验证之处。`;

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
    const fields = await parseJson(request, schema);
    const repos: string[] = [];
    for (const url of fields.repos) {
      const name = repoNameFromUrl(url);
      if (!name) return Response.json({ error: "请使用包含 owner/repo 的 GitHub 仓库 URL" }, { status: 400 });
      repos.push(name);
    }
    const primaryRepo = repos[0] ?? "";
    if (!primaryRepo && (!fields.title || !fields.prompt)) {
      return Response.json({ error: "请输入 GitHub 仓库 URL，或填写研究主题和研究要求" }, { status: 400 });
    }
    const input = {
      ...fields,
      title: fields.title || primaryRepo.slice(0, 120),
      prompt: fields.prompt || defaultAnalysisPrompt,
      repos: [...new Set(repos)].map((name) => `https://github.com/${name}`),
    };
    getProfile(input.profileId);
    const taxonomy = taxonomySummary();
    const validTopics = new Set(taxonomy.topics.map((t) => t.id));
    const validTags = new Set(taxonomy.tags.map((t) => t.id));
    const badTopic = input.suggestedTopics.find((id) => !validTopics.has(id));
    const badTag = input.suggestedTags.find((id) => !validTags.has(id));
    if (badTopic) return Response.json({ error: `建议主题「${badTopic}」不存在` }, { status: 400 });
    if (badTag) return Response.json({ error: `建议标签「${badTag}」不存在` }, { status: 400 });
    const state = new StateStore();
    if (!input.enqueue) {
      const topic = state.createTopic({ ...input, status: "backlog" });
      return Response.json({ topic, job: null }, { status: 201 });
    }
    const queue = new QueueStore(state.db);
    const key = createHash("sha256").update(`generate:${JSON.stringify(input)}`).digest("hex");
    state.db.exec("BEGIN IMMEDIATE");
    try {
      const active = queue.findActiveByIdempotency(key);
      if (active) {
        const payload = JSON.parse(active.payloadJson) as { topicId?: string };
        const response = Response.json({ topic: payload.topicId ? state.getTopic(payload.topicId) : null, job: active, deduplicated: true });
        state.db.exec("COMMIT");
        return response;
      }
      const topic = state.createTopic({ ...input, status: "queued" });
      const { job } = queue.enqueueJob({
        type: "generate_article",
        payload: { topicId: topic.id, ...input },
        profileId: input.profileId,
        idempotencyKey: key,
      });
      const response = Response.json({ topic: state.updateTopic(topic.id, { latestJobId: job.id }), job }, { status: 202 });
      state.db.exec("COMMIT");
      return response;
    } catch (error) {
      state.db.exec("ROLLBACK");
      throw error;
    }
  } catch (error) { return jsonError(error); }
}
