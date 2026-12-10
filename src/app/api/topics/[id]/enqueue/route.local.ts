import { createHash } from "node:crypto";
import { assertMutation, jsonError } from "../../../../../lib/server/api";
import { ArticleStore } from "../../../../../lib/store/articles";
import { QueueStore } from "../../../../../lib/store/queue";
import { StateStore } from "../../../../../lib/store/state";
import {
  articleConflictBody,
  findActiveGenerateJobRepoConflict,
  findPublishedArticleRepoConflict,
  jobConflictBody,
} from "../../../../../lib/topics/repo-duplicates";

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    assertMutation(_request);
    const { id } = await params;
    const state = new StateStore();
    const topic = state.getTopic(id);
    if (!topic) return Response.json({ error: "主题不存在" }, { status: 404 });
    if (topic.status !== "backlog" && topic.status !== "failed") return Response.json({ error: `当前状态 ${topic.status} 不能直接入队` }, { status: 409 });
    if (topic.repos.length > 0) {
      const articleConflict = findPublishedArticleRepoConflict(await new ArticleStore().listArticles(), topic.repos);
      if (articleConflict) return Response.json(articleConflictBody(articleConflict), { status: 409 });
    }
    const key = createHash("sha256").update(`topic:${topic.id}`).digest("hex");
    const queue = new QueueStore(state.db);
    state.db.exec("BEGIN IMMEDIATE");
    try {
      if (!queue.findActiveByIdempotency(key)) {
        const jobConflict = findActiveGenerateJobRepoConflict(queue.listActiveJobs(), topic.repos, topic.id);
        if (jobConflict) {
          const response = Response.json(jobConflictBody(jobConflict), { status: 409 });
          state.db.exec("COMMIT");
          return response;
        }
      }
      const { job, deduplicated } = queue.enqueueJob({
        type: "generate_article",
        payload: { topicId: topic.id, title: topic.title, prompt: topic.prompt, repos: topic.repos, suggestedTopics: topic.suggestedTopics, suggestedTags: topic.suggestedTags },
        profileId: topic.profileId,
        idempotencyKey: key,
      });
      state.updateTopic(id, { status: "queued", latestJobId: job.id });
      const response = Response.json({ topic: state.getTopic(id), job, deduplicated }, { status: deduplicated ? 200 : 202 });
      state.db.exec("COMMIT");
      return response;
    } catch (error) {
      state.db.exec("ROLLBACK");
      throw error;
    }
  } catch (error) { return jsonError(error); }
}
