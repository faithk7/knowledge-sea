import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import type { Taxonomy } from "../../content/schema";
import { fetchGithubRepoTopics } from "../../harness/github-topics";
import { rewriteSystemPrompt } from "../../harness/prompts";
import { getHarnessAdapter } from "../../harness/registry";
import { buildRewriteContext } from "../../rewrite/context";
import { ArticleStore } from "../../store/articles";
import { publishStagedArticle, taxonomySummary, withContentPublishLock } from "../../store/publish";
import type { JobHandler } from "../types";
import { registerNewTaxonomyTags, resolveTagsWithTiers, resolveTaxonomyTerms, taxonomyCorpus, type TaxonomyTerm } from "./generate-article";

const payloadSchema = z.object({
  slug: z.string().min(1),
  instruction: z.string().trim().max(20000).default(""),
  noteIds: z.array(z.string().min(1)).max(100).default([]),
  includeReplies: z.boolean().default(true),
  useDeepWiki: z.boolean().default(true),
  markNotesResolved: z.boolean().default(false),
  clearNotes: z.boolean().default(false),
});

function stripFence(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:markdown|md|yaml)?\s*\n([\s\S]*?)\n```$/.exec(trimmed);
  return match?.[1]?.trim() ?? trimmed;
}

export function normalizeRewriteMarkdownDetailed(
  output: string,
  article: NonNullable<Awaited<ReturnType<ArticleStore["getArticle"]>>>,
  profileId: string,
  taxonomy: Taxonomy,
  citations: Array<{ url?: string }> = [],
  githubTopics: string[] = [],
): { markdown: string; newTerms: TaxonomyTerm[] } {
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
  const oldSource = article.source ?? undefined;
  const title = typeof fm.title === "string" && fm.title.trim() ? fm.title.trim() : article.title;
  const summary = typeof fm.summary === "string" && fm.summary.trim() ? fm.summary.trim().slice(0, 300) : article.summary;
  const corpus = taxonomyCorpus(title, summary, oldSource?.repos ?? [], body);
  const topics = resolveTaxonomyTerms(strings(fm.topics), [], taxonomy.topics, corpus, 2, 2, true);
  const tagResolution = resolveTagsWithTiers(strings(fm.tags), [], githubTopics, taxonomy, corpus);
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
    title,
    summary,
    topics,
    tags: tagResolution.tags,
    language: fm.language === "en" ? "en" : article.language,
    status: "published",
    access: "free",
    published_at: article.publishedAt,
    updated_at: new Date().toISOString(),
    recommended: article.recommended,
    related: article.related,
    source,
  };
  return { markdown: `---\n${stringifyYaml(normalized).trim()}\n---\n\n${body.trim()}\n`, newTerms: tagResolution.newTerms };
}

export function normalizeRewriteMarkdown(
  output: string,
  article: NonNullable<Awaited<ReturnType<ArticleStore["getArticle"]>>>,
  profileId: string,
  taxonomy: Taxonomy,
  citations: Array<{ url?: string }> = [],
): string {
  return normalizeRewriteMarkdownDetailed(output, article, profileId, taxonomy, citations).markdown;
}

export const rewriteArticleHandler: JobHandler<z.infer<typeof payloadSchema>, { slug: string; title: string; backupPath?: string; resolvedCount: number; clearedCount: number }> = {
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
    const sourceRepos = article.source?.repos ?? [];
    const githubTopics = await fetchGithubRepoTopics(sourceRepos, ctx.signal);
    let context = buildRewriteContext({
      article,
      instruction: payload.instruction,
      notes,
      replies,
      budgetChars: ctx.profile.contextBudgetChars,
      useDeepWiki: payload.useDeepWiki,
      includeReplies: payload.includeReplies,
    });
    if (githubTopics.length > 0) context += `\n\nGitHub 仓库 Topics：${githubTopics.join(", ")}`;
    const result = await adapter.run({
      jobId: ctx.job.id,
      jobType: ctx.job.type,
      profile: ctx.profile,
      systemPrompt: rewriteSystemPrompt(taxonomy),
      userPrompt: context,
      articleTitle: article.title,
      repos: payload.useDeepWiki ? sourceRepos : [],
      workingDir: staging,
      signal: ctx.signal,
      onLog: ctx.log,
    });
    if (ctx.signal.aborted) throw new Error("任务已取消或超时");
    const normalized = normalizeRewriteMarkdownDetailed(result.outputText, article, ctx.profile.id, taxonomy, result.citations ?? [], githubTopics);
    writeFileSync(join(staging, "index.md"), normalized.markdown);
    let resolvedCount = 0;
    let clearedCount = 0;
    const published = await withContentPublishLock(async () => {
      registerNewTaxonomyTags(process.cwd(), normalized.newTerms);
      const published = await publishStagedArticle(staging, process.cwd(), { overwriteSlug: article.slug, revisionId: ctx.job.id });
      const articles = await new ArticleStore().listArticles();
      ctx.state.syncSearchIndex(articles);
      if (payload.clearNotes) {
        for (const note of notes) {
          if (ctx.state.deleteNote(note.id)) clearedCount += 1;
        }
      } else if (payload.markNotesResolved) {
        for (const note of notes) {
          if (ctx.state.updateNote(note.id, { status: "resolved" })) resolvedCount += 1;
        }
      }
      return published;
    });
    if (published.backupPath) ctx.log("info", `改写前版本已备份：${published.backupPath}`);
    ctx.log("info", `文章已改写发布：/articles/${published.slug}/`);
    return { slug: published.slug, title: published.title, backupPath: published.backupPath, resolvedCount, clearedCount };
  },
};
