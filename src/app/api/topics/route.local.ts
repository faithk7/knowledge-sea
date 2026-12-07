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

const defaultAnalysisPrompt = `请深入分析所关联的 GitHub 仓库，写一篇面向开发者的源码导读，把篇幅主要用在整体架构与关键技术实现。
1. 用一小段说明项目解决的问题和典型场景，随后给出系统架构总图。把关键目录和包映射到实际运行的组件，标注入口、模块职责、依赖方向、进程或服务边界、状态与存储位置，以及外部依赖。
2. 从真实入口追踪几条独立的核心链路。证据充足时配 3–5 张 Mermaid 时序图，分别呈现初始化、典型请求、流式事件或异步任务、工具回调与失败恢复等适用场景。图中标出参与组件、调用和返回、跨边界数据。结合实际函数、类、精炼的真实源码片段（5–25 行，标明文件路径与符号）与状态变化解释这些交互。
3. 深入解释最能体现项目取舍的两到四项机制，每项用「### 机制：名称」标题，并在小节开头放一张对应的 Mermaid 图或 text 文本图。让图呈现调用顺序、数据关系或状态变化，再结合关键源码片段、源码路径和符号解释核心数据结构、协议契约、设计选择及其影响。
4. 用接入图和最小可运行代码/配置片段串起上手所需的文件、配置和组件，用部署图标清运行边界。选型与排障分开画决策图，分别标出选择条件、可观察症状与下一步检查。末尾简述已知限制。用 DeepWiki 寻找线索，再以关键源码、配置和仓库文档核对结论，严禁虚构不存在的 API，标明推断和未验证之处。`;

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
