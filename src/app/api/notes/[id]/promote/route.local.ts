import { createHash } from "node:crypto";
import { assertMutation, jsonError } from "../../../../../lib/server/api";
import { ArticleStore } from "../../../../../lib/store/articles";
import { QueueStore } from "../../../../../lib/store/queue";
import { StateStore } from "../../../../../lib/store/state";

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    assertMutation(_request);
    const { id } = await params;
    const state = new StateStore();
    const note = state.getNote(id);
    if (!note) return Response.json({ error: "笔记不存在" }, { status: 404 });
    const article = await new ArticleStore().getArticle(note.slug);
    const replies = state.listReplies([id]);
    const thread = [note.body, ...replies.map((r) => `${r.author === "user" ? "追问" : "回答"}：${r.body}`)].join("\n\n");
    const title = `深入研究：${note.body.replace(/\s+/g, " ").slice(0, 70)}`;
    const prompt = `来源文章：${article?.title ?? note.slug}\n\n将以下问答线程扩展成一篇结构完整的深度研究文章。保留问题意识，但补充背景、机制、实践建议和参考来源。\n\n${thread}`;
    const key = createHash("sha256").update(`promote:${note.id}`).digest("hex");
    const queue = new QueueStore();
    const active = queue.findActiveByIdempotency(key);
    if (active) {
      const payload = JSON.parse(active.payloadJson) as { topicId?: string };
      return Response.json({ topic: payload.topicId ? state.getTopic(payload.topicId) : null, job: active, deduplicated: true });
    }
    const topic = state.createTopic({
      title,
      prompt,
      repos: article?.source?.repos ?? [],
      profileId: "deep-research-default",
      status: "queued",
      suggestedTopics: article?.topics ?? [],
      suggestedTags: article?.tags ?? [],
    });
    const { job, deduplicated } = queue.enqueueJob({
      type: "generate_article",
      payload: { topicId: topic.id, title, prompt, repos: topic.repos, suggestedTopics: topic.suggestedTopics, suggestedTags: topic.suggestedTags },
      profileId: topic.profileId,
      idempotencyKey: key,
    });
    state.updateTopic(topic.id, { latestJobId: job.id });
    return Response.json({ topic: state.getTopic(topic.id), job, deduplicated }, { status: deduplicated ? 200 : 202 });
  } catch (error) { return jsonError(error); }
}
