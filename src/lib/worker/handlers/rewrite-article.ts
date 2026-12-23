import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { splitModelFrontmatter } from "../../content/frontmatter";
import type { Taxonomy } from "../../content/schema";
import { fetchGithubRepoTopics } from "../../harness/github-topics";
import { rewriteSystemPrompt } from "../../harness/prompts";
import { getHarnessAdapter } from "../../harness/registry";
import { buildRewriteContext } from "../../rewrite/context";
import { ArticleStore } from "../../store/articles";
import { loadForJob, publishStagedArticle, withContentPublishLock } from "../../store/publish";
import { illustrateParagraphs, updateRepairCheckpointMarkdown } from "../paragraph-diagrams";
import { validateAndRepairMarkdown } from "../validation-repair";
import type { HarnessRequest } from "../../harness/types";
import type { JobHandler } from "../types";
import type { Note, NoteReply } from "../../store/types";
import { decodeRepairCheckpoint, encodeRepairCheckpoint, registerNewTaxonomyTags, resolveTagsWithTiers, resolveTaxonomyTerms, stableJobFingerprint, taxonomyCorpus, type TaxonomyTerm } from "./generate-article";

const payloadSchema = z.object({
  slug: z.string().min(1),
  instruction: z.string().trim().max(20000).default(""),
  noteIds: z.array(z.string().min(1)).max(100).default([]),
  includeReplies: z.boolean().default(true),
  useDeepWiki: z.boolean().default(true),
  markNotesResolved: z.boolean().default(false),
  clearNotes: z.boolean().default(false),
});

function notesAndRepliesFingerprint(notes: Note[], replies: NoteReply[]): string {
  return JSON.stringify({
    notes: notes.map((note) => [
      note.id, note.kind, note.status, note.blockId, note.quoteExact, note.quotePrefix, note.quoteSuffix,
      note.quoteRaw, note.snippetKind, note.snippetLanguage, note.blockIndex, note.anchorSection,
      note.anchorArticleUpdatedAt, note.body, note.updatedAt,
    ]),
    replies: replies.map((reply) => [reply.id, reply.noteId, reply.author, reply.body, reply.sourcesJson, reply.createdAt]),
  });
}

export function normalizeRewriteMarkdownDetailed(
  output: string,
  article: NonNullable<Awaited<ReturnType<ArticleStore["getArticle"]>>>,
  profileId: string,
  taxonomy: Taxonomy,
  citations: Array<{ url?: string }> = [],
  githubTopics: string[] = [],
): { markdown: string; newTerms: TaxonomyTerm[] } {
  const { frontmatter: fm, body } = splitModelFrontmatter(output);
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
    const { articles, redirects, taxonomy } = await loadForJob(ctx.log);
    const articleSlugs = new Set([...articles.map((a) => a.slug), ...Object.keys(redirects)]);
    const article = articles.find((a) => a.slug === payload.slug);
    if (!article) throw new Error(`文章不存在：${payload.slug}`);
    const notes = [...new Set(payload.noteIds)]
      .map((id) => ctx.state.getNote(id))
      .filter((note): note is NonNullable<typeof note> => Boolean(note && note.slug === payload.slug));
    const replies = payload.includeReplies ? ctx.state.listReplies(notes.map((note) => note.id)) : [];
    const adapter = getHarnessAdapter(ctx.profile.adapter);
    const staging = join(process.cwd(), ".data", "staging", ctx.job.id);
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    const sourceRepos = article.source?.repos ?? [];
    const fingerprint = stableJobFingerprint(ctx.profile, ctx.job, [article.markdown, notesAndRepliesFingerprint(notes, replies)]);
    const request: HarnessRequest = {
      jobId: ctx.job.id,
      jobType: ctx.job.type,
      profile: ctx.profile,
      systemPrompt: rewriteSystemPrompt(taxonomy),
      userPrompt: "",
      articleTitle: article.title,
      repos: payload.useDeepWiki ? sourceRepos : [],
      workingDir: staging,
      draftStore: { queue: ctx.queue, owner: ctx.job.leaseOwner ?? "", fingerprint },
      signal: ctx.signal,
      onLog: ctx.log,
      onActivity: ctx.onActivity,
    };
    const checkpointDraft = ctx.queue.articleDraft(ctx.job.id, fingerprint)?.repairSource;
    const restored = checkpointDraft ? decodeRepairCheckpoint(checkpointDraft) : null;
    let normalized: { markdown: string; newTerms: TaxonomyTerm[] };
    if (restored) {
      ctx.log("info", "已恢复补图前的完整草稿");
      normalized = restored;
    } else {
      const githubTopics = await fetchGithubRepoTopics(sourceRepos, ctx.signal);
      request.userPrompt = buildRewriteContext({
        article,
        instruction: payload.instruction,
        notes,
        replies,
        budgetChars: ctx.profile.contextBudgetChars,
        useDeepWiki: payload.useDeepWiki,
        includeReplies: payload.includeReplies,
      });
      if (githubTopics.length > 0) request.userPrompt += `\n\nGitHub 仓库 Topics：${githubTopics.join(", ")}`;
      const result = await adapter.run(request);
      if (ctx.signal.aborted) throw new Error("任务已取消或超时");
      normalized = normalizeRewriteMarkdownDetailed(result.outputText, article, ctx.profile.id, taxonomy, result.citations ?? [], githubTopics);
    }
    const whole = (!payload.instruction && !notes.length) || /^(图解化密集段落)$|(?:全文|整篇|全篇)(?:改写|重写|补图)|(?:改写|重写)(?:全文|整篇|全篇)|(?:whole|entire|full) article/i.test(payload.instruction);
    const previous = whole ? undefined : article.markdown;
    const checkpoint = encodeRepairCheckpoint(normalized.markdown, normalized.newTerms);
    let markdown = await illustrateParagraphs(adapter, request, normalized.markdown, previous, checkpoint);
    ctx.signal.throwIfAborted();
    const oldOrigin = article.source?.origin ?? "generated";
    markdown = await validateAndRepairMarkdown({
      adapter,
      request,
      stagingDir: staging,
      articleSlugs,
      mechanismDiagrams: oldOrigin === "generated" ? { requireSection: sourceRepos.length > 0 } : undefined,
      markdown,
      source: updateRepairCheckpointMarkdown(checkpoint, markdown),
    });
    ctx.signal.throwIfAborted();
    writeFileSync(join(staging, "index.md"), markdown);
    let resolvedCount = 0;
    let clearedCount = 0;
    const published = await withContentPublishLock(async () => {
      registerNewTaxonomyTags(process.cwd(), normalized.newTerms);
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
    return { slug: published.slug, title: published.title, backupPath: published.backupPath, resolvedCount, clearedCount };
  },
};
