import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import type { Taxonomy } from "../../content/schema";
import { rewriteSystemPrompt } from "../../harness/prompts";
import { getHarnessAdapter } from "../../harness/registry";
import { buildRewriteContext } from "../../rewrite/context";
import { ArticleStore } from "../../store/articles";
import { publishStagedArticle, taxonomySummary, withContentPublishLock } from "../../store/publish";
import type { JobHandler } from "../types";

const payloadSchema = z.object({
  slug: z.string().min(1),
  instruction: z.string().trim().max(20000).default(""),
  noteIds: z.array(z.string().min(1)).max(100).default([]),
  includeReplies: z.boolean().default(true),
  useDeepWiki: z.boolean().default(true),
  markNotesResolved: z.boolean().default(false),
});

function stripFence(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:markdown|md|yaml)?\s*\n([\s\S]*?)\n```$/.exec(trimmed);
  return match?.[1]?.trim() ?? trimmed;
}

function normalizeRewriteMarkdown(
  output: string,
  article: NonNullable<Awaited<ReturnType<ArticleStore["getArticle"]>>>,
  profileId: string,
  taxonomy: Taxonomy,
  citations: Array<{ url?: string }> = [],
): string {
  const text = stripFence(output);
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$/.exec(text);
  let fm: Record<string, unknown> = {};
  let body = text;
  if (match) {
    try {
      fm = (parseYaml(match[1]!) as Record<string, unknown>) ?? {};
      body = match[2] ?? "";
    } catch {
      body = text;
    }
  }
  const strings = (value: unknown) => Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : [];
  const validTopics = new Set(taxonomy.topics.map((t) => t.id));
  const validTags = new Set(taxonomy.tags.map((t) => t.id));
  const modelTopics = strings(fm.topics).filter((id) => validTopics.has(id));
  const modelTags = strings(fm.tags).filter((id) => validTags.has(id));
  const oldSource = article.source ?? undefined;
  const modelSource = typeof fm.source === "object" && fm.source !== null ? (fm.source as Record<string, unknown>) : {};
  const generatedReferences = citations.map((c) => c.url).filter((x): x is string => typeof x === "string" && /^https?:\/\//.test(x));
  const source = {
    origin: oldSource?.origin ?? "generated",
    profile: profileId,
    repos: oldSource?.repos ?? [],
    references: [...new Set([...(oldSource?.references ?? []), ...strings(modelSource.references).filter((url) => /^https?:\/\//.test(url)), ...generatedReferences])].slice(0, 50),
    generated_at: oldSource?.generated_at ?? new Date().toISOString(),
  };
  const normalized = {
    slug: article.slug,
    title: typeof fm.title === "string" && fm.title.trim() ? fm.title.trim() : article.title,
    summary: typeof fm.summary === "string" && fm.summary.trim() ? fm.summary.trim().slice(0, 300) : article.summary,
    topics: modelTopics.length > 0 ? [...new Set(modelTopics)].slice(0, 3) : article.topics,
    tags: modelTags.length > 0 ? [...new Set(modelTags)].slice(0, 5) : article.tags,
    language: fm.language === "en" ? "en" : article.language,
    status: "published",
    access: "free",
    published_at: article.publishedAt,
    updated_at: new Date().toISOString(),
    recommended: article.recommended,
    related: article.related,
    source,
  };
  return `---\n${stringifyYaml(normalized).trim()}\n---\n\n${body.trim()}\n`;
}

export const rewriteArticleHandler: JobHandler<z.infer<typeof payloadSchema>, { slug: string; title: string; backupPath?: string; resolvedCount: number }> = {
  type: "rewrite_article",
  payloadSchema,
  async execute(ctx) {
    const payload = ctx.payload;
    const store = new ArticleStore();
    const article = await store.getArticle(payload.slug);
    if (!article) throw new Error(`文章不存在：${payload.slug}`);
    const notes = [...new Set(payload.noteIds)]
      .map((id) => ctx.state.getNote(id))
      .filter((note): note is NonNullable<typeof note> => Boolean(note && note.slug === payload.slug));
    const replies = payload.includeReplies ? ctx.state.listReplies(notes.map((note) => note.id)) : [];
    const taxonomy = taxonomySummary();
    const adapter = getHarnessAdapter(ctx.profile.adapter);
    const staging = join(process.cwd(), ".data", "staging", ctx.job.id);
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    const context = buildRewriteContext({
      article,
      instruction: payload.instruction,
      notes,
      replies,
      budgetChars: ctx.profile.contextBudgetChars,
      useDeepWiki: payload.useDeepWiki,
      includeReplies: payload.includeReplies,
    });
    const result = await adapter.run({
      jobId: ctx.job.id,
      jobType: ctx.job.type,
      profile: ctx.profile,
      systemPrompt: rewriteSystemPrompt(taxonomy),
      userPrompt: context,
      articleTitle: article.title,
      repos: payload.useDeepWiki ? (article.source?.repos ?? []) : [],
      workingDir: staging,
      signal: ctx.signal,
      onLog: ctx.log,
    });
    if (ctx.signal.aborted) throw new Error("任务已取消或超时");
    const markdown = normalizeRewriteMarkdown(result.outputText, article, ctx.profile.id, taxonomy, result.citations ?? []);
    writeFileSync(join(staging, "index.md"), markdown);
    let resolvedCount = 0;
    const published = await withContentPublishLock(async () => {
      const published = await publishStagedArticle(staging, process.cwd(), { overwriteSlug: article.slug, revisionId: ctx.job.id });
      const articles = await new ArticleStore().listArticles();
      ctx.state.syncSearchIndex(articles);
      if (payload.markNotesResolved) {
        for (const note of notes) {
          if (ctx.state.updateNote(note.id, { status: "resolved" })) resolvedCount += 1;
        }
      }
      return published;
    });
    if (published.backupPath) ctx.log("info", `改写前版本已备份：${published.backupPath}`);
    ctx.log("info", `文章已改写发布：/articles/${published.slug}/`);
    return { slug: published.slug, title: published.title, backupPath: published.backupPath, resolvedCount };
  },
};
