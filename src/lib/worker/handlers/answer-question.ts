import { z } from "zod";
import { answerSystemPrompt } from "../../harness/prompts";
import { getHarnessAdapter } from "../../harness/registry";
import { buildQuestionContext } from "../../qa/context";
import { ArticleStore } from "../../store/articles";
import type { JobHandler } from "../types";

const payloadSchema = z.object({ noteId: z.string().min(1) });

export const answerQuestionHandler: JobHandler<z.infer<typeof payloadSchema>, { replyId: string }> = {
  type: "answer_question",
  payloadSchema,
  async execute(ctx) {
    const note = ctx.state.getNote(ctx.payload.noteId);
    if (!note) throw new Error(`笔记不存在：${ctx.payload.noteId}`);
    const article = await new ArticleStore().getArticle(note.slug);
    if (!article) throw new Error(`文章不存在：${note.slug}`);
    const replies = ctx.state.listReplies([note.id]);
    const context = buildQuestionContext({ article, note, replies, budgetChars: ctx.profile.contextBudgetChars });
    const adapter = getHarnessAdapter(ctx.profile.adapter);
    const result = await adapter.run({
      jobId: ctx.job.id,
      jobType: ctx.job.type,
      profile: ctx.profile,
      systemPrompt: answerSystemPrompt,
      userPrompt: context,
      repos: article.source?.repos ?? [],
      workingDir: process.cwd(),
      signal: ctx.signal,
      onLog: ctx.log,
    });
    if (ctx.signal.aborted) throw new Error("任务已取消或超时");
    const reply = ctx.state.addReply({
      noteId: note.id,
      author: "assistant",
      body: result.outputText.trim(),
      sources: result.citations ?? [],
      jobId: ctx.job.id,
    });
    ctx.state.updateNote(note.id, { status: "answered" });
    const articles = await new ArticleStore().listArticles();
    ctx.state.syncSearchIndex(articles);
    return { replyId: reply.id };
  },
};
