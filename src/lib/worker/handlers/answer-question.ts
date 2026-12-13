import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { answerSystemPrompt, codeCommentarySystemPrompt } from "../../harness/prompts";
import { getHarnessAdapter } from "../../harness/registry";
import { buildQuestionContext } from "../../qa/context";
import { ArticleStore } from "../../store/articles";
import { loadForJob, withContentPublishLock } from "../../store/publish";
import type { JobHandler } from "../types";

const payloadSchema = z.object({ noteId: z.string().min(1), mode: z.enum(["answer", "code_commentary"]).default("answer") });

export const answerQuestionHandler: JobHandler<z.infer<typeof payloadSchema>, { replyId: string }> = {
  type: "answer_question",
  payloadSchema,
  async execute(ctx) {
    const note = ctx.state.getNote(ctx.payload.noteId);
    if (!note) throw new Error(`笔记不存在：${ctx.payload.noteId}`);
    const { articles } = await loadForJob(ctx.log);
    const article = articles.find((a) => a.slug === note.slug);
    if (!article) throw new Error(`文章不存在：${note.slug}`);
    const replies = ctx.state.listReplies([note.id]);
    const context = buildQuestionContext({ article, note, replies, budgetChars: ctx.profile.contextBudgetChars });
    const adapter = getHarnessAdapter(ctx.profile.adapter);
    const staging = join(process.cwd(), ".data", "staging", ctx.job.id);
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    let result: Awaited<ReturnType<typeof adapter.run>>;
    try {
      result = await adapter.run({
        jobId: ctx.job.id,
        jobType: ctx.job.type,
        profile: ctx.profile,
        systemPrompt: ctx.payload.mode === "code_commentary" ? codeCommentarySystemPrompt : answerSystemPrompt,
        userPrompt: context,
        repos: article.source?.repos ?? [],
        workingDir: staging,
        signal: ctx.signal,
        onLog: ctx.log,
      });
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
    if (ctx.signal.aborted) throw new Error("任务已取消或超时");
    const reply = ctx.state.addReply({
      noteId: note.id,
      author: "assistant",
      body: result.outputText.trim(),
      sources: result.citations ?? [],
      jobId: ctx.job.id,
    });
    ctx.state.updateNote(note.id, { status: "answered" });
    await withContentPublishLock(async () => {
      const articles = await new ArticleStore().listArticles();
      ctx.state.syncSearchIndex(articles);
    });
    return { replyId: reply.id };
  },
};
