import { createHash } from "node:crypto";
import { z } from "zod";
import { repoNameFromUrl } from "../../../lib/harness/mcp";
import { getProfile } from "../../../lib/harness/profiles";
import { assertMutation, jsonError, parseJson } from "../../../lib/server/api";
import { ArticleStore } from "../../../lib/store/articles";
import { QueueStore } from "../../../lib/store/queue";
import { StateStore } from "../../../lib/store/state";
import { taxonomySummary } from "../../../lib/store/publish";
import {
  articleConflictBody,
  findActiveGenerateJobRepoConflict,
  findBacklogTopicRepoConflict,
  findPublishedArticleRepoConflict,
  jobConflictBody,
  topicConflictBody,
} from "../../../lib/topics/repo-duplicates";

const schema = z.object({
  title: z.string().trim().max(160).default(""),
  prompt: z.string().trim().max(20000).default(""),
  repos: z.array(z.string().trim().min(1)).max(5).default([]),
  profileId: z.string().default("deep-research-default"),
  suggestedTopics: z.array(z.string()).max(3).default([]),
  suggestedTags: z.array(z.string()).max(5).default([]),
  enqueue: z.boolean().default(true),
});

const defaultAnalysisPrompt = `请深入分析所关联的 GitHub 仓库，写一篇面向开发者的「高密度可视化 + 可复现核心代码」源码导读，把篇幅主要用在整体架构与关键技术实现，让读者既能一眼看懂系统原理，也能参考文中的图与代码实现类似机制。用「图 + 表」讲清核心结构、交互与状态，避免大段纯文字堆砌；所有 Mermaid 图严守单张图节点 ≤ 8 个（超了就拆图）、优先 flowchart TD（纵向）、节点文案 ≤ 12 个汉字且不塞 <br/>/?/#/括号、分支标签 ≤ 6 个字、同一判断节点不挂 5 个以上分支、宁可拆图不拉长横向链。
1. 用一小段说明项目解决的问题和典型场景，随后给出系统架构总图（超过 8 个节点则按层级拆图，并可配简洁 ASCII 目录树或结构线框）。把关键目录和包映射到实际运行的组件，标注入口、模块职责、依赖方向、进程或服务边界、状态与存储位置，以及外部依赖。
2. 从真实入口追踪几条独立的核心链路。证据充足时配 3–5 张 Mermaid 时序图（\`sequenceDiagram\`）或流程图（\`flowchart TD\`），分别呈现初始化、典型请求、流式事件/异步投递、工具回调与失败恢复等场景；遇到状态流转、占槽/超时与释放边界时配 \`stateDiagram-v2\` 并紧跟状态矩阵表，表/实体关系配 \`erDiagram\`，模块接口层级配 \`classDiagram\`；flowchart 使用语义形状与 :::entry/core/store/external/async/ok/warn/danger 角色。每张图旁附 1–2 段 8–30 行的真实核心源码片段（标明文件路径与符号，聚焦类型/协议/关键控制流），正文只用简短段落点出不变量与设计取舍。
3. 深入解释最能体现项目取舍的两到四项机制，每项用「### 机制：名称」标题，并在小节开头放一张对应的 Mermaid 图或 text 文本图，紧接呈现核心数据结构、接口契约与关键实现片段（可直接供工程借鉴），再用短段说明设计选择、竞态边界及其影响。
4. 用接入图和最小可运行代码/配置片段串起上手所需的文件、配置和组件，用部署图标清运行边界。选型与排障分开画决策图，分别标出选择条件、可观察症状与下一步检查。末尾简述已知限制与架构级可复用要点。用 DeepWiki 寻找线索，再以关键源码、配置和仓库文档核对结论，严禁虚构不存在的 API，未核对之处明确写「材料未说明」。
5. 检索并核验外部参考来源：除目标仓库外，使用 web_search 主动检索同类高星 GitHub 仓库（生态上下游、竞品对照、参考实现）与 2–5 篇深度技术文章/官方规范，并用 read_url 核验真实 URL 与内容后再引用。文末「## 参考来源」不能只罗列目标仓库内部文件路径，必须分组为「### 目标仓库与核心源码」「### 相关高星 GitHub 仓库」「### 相关深度文章与官方资料」，每条给真实可点击链接和一句话价值说明；重要外部 URL 同步填入 frontmatter source.references。未检索或核验的细节写「材料未说明」，严禁编造 URL、star 数或结论。`;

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
    if (input.repos.length > 0) {
      const articleConflict = findPublishedArticleRepoConflict(await new ArticleStore().listArticles(), input.repos);
      if (articleConflict) return Response.json(articleConflictBody(articleConflict), { status: 409 });
    }
    const state = new StateStore();
    const queue = new QueueStore(state.db);
    if (!input.enqueue) {
      state.db.exec("BEGIN IMMEDIATE");
      try {
        const jobConflict = findActiveGenerateJobRepoConflict(queue.listActiveJobs(), input.repos);
        if (jobConflict) {
          const response = Response.json(jobConflictBody(jobConflict), { status: 409 });
          state.db.exec("COMMIT");
          return response;
        }
        const backlogConflict = findBacklogTopicRepoConflict(state.listTopics(), input.repos);
        if (backlogConflict) {
          const response = Response.json(topicConflictBody(backlogConflict), { status: 409 });
          state.db.exec("COMMIT");
          return response;
        }
        const topic = state.createTopic({ ...input, status: "backlog" });
        const response = Response.json({ topic, job: null }, { status: 201 });
        state.db.exec("COMMIT");
        return response;
      } catch (error) {
        state.db.exec("ROLLBACK");
        throw error;
      }
    }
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
      const jobConflict = findActiveGenerateJobRepoConflict(queue.listActiveJobs(), input.repos);
      if (jobConflict) {
        const response = Response.json(jobConflictBody(jobConflict), { status: 409 });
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
