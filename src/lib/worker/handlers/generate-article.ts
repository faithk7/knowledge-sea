import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { articleSystemPrompt } from "../../harness/prompts";
import { getHarnessAdapter } from "../../harness/registry";
import { ArticleStore } from "../../store/articles";
import { publishStagedArticle, taxonomySummary, withContentPublishLock } from "../../store/publish";
import type { Taxonomy } from "../../content/schema";
import type { JobHandler } from "../types";

const payloadSchema = z.object({
  topicId: z.string().min(1),
  title: z.string().min(1).max(160),
  prompt: z.string().min(1),
  repos: z.array(z.string().url()).default([]),
  suggestedTopics: z.array(z.string()).default([]),
  suggestedTags: z.array(z.string()).default([]),
});

function slugify(title: string): string {
  const base = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  return base || `generated-${createHash("sha256").update(title).digest("hex").slice(0, 10)}`;
}

function stripFence(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:markdown|md|yaml)?\s*\n([\s\S]*?)\n```$/.exec(trimmed);
  return match?.[1]?.trim() ?? trimmed;
}

export type TaxonomyTerm = Taxonomy["topics"][number];

function normalizeLookupKey(value: string): string {
  return value.trim().toLowerCase().replace(/[\s_]+/g, "-");
}

export function matchTaxonomyTerms(values: string[], terms: TaxonomyTerm[]): string[] {
  const lookup = new Map<string, string>();
  for (const term of terms) {
    for (const key of [term.id, term.label]) {
      const normalized = normalizeLookupKey(key);
      if (normalized && !lookup.has(normalized)) lookup.set(normalized, term.id);
    }
  }
  const seen = new Set<string>();
  const matched: string[] = [];
  for (const value of values) {
    const id = lookup.get(normalizeLookupKey(value));
    if (id && !seen.has(id)) {
      seen.add(id);
      matched.push(id);
    }
  }
  return matched;
}

function isAsciiPhrase(phrase: string): boolean {
  return /^[\x20-\x7e]+$/.test(phrase);
}

function countPhrase(corpus: string, phrase: string): number {
  const needle = phrase.trim().toLowerCase();
  if (!needle) return 0;
  const bounded = isAsciiPhrase(needle);
  let count = 0;
  let start = 0;
  while (start <= corpus.length) {
    const index = corpus.indexOf(needle, start);
    if (index < 0) break;
    const before = corpus[index - 1];
    const after = corpus[index + needle.length];
    const asciiBoundary = !/[a-z0-9]/.test(before ?? "") && !/[a-z0-9]/.test(after ?? "");
    if (!bounded || asciiBoundary) count += 1;
    start = index + needle.length;
  }
  return count;
}

function scoreTaxonomyTerm(corpus: string, term: TaxonomyTerm): number {
  const id = term.id.toLowerCase();
  const spacedId = id.replace(/-/g, " ");
  return countPhrase(corpus, id) * 3
    + (spacedId === id ? 0 : countPhrase(corpus, spacedId) * 3)
    + countPhrase(corpus, term.label) * 2;
}

export function inferTaxonomyTerms(corpus: string, terms: TaxonomyTerm[], cap: number): string[] {
  return terms
    .map((term, index) => ({ id: term.id, index, score: scoreTaxonomyTerm(corpus, term) }))
    .filter((term) => term.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, cap)
    .map((term) => term.id);
}

export function resolveTaxonomyTerms(
  modelValues: string[],
  suggestedValues: string[],
  terms: TaxonomyTerm[],
  corpus: string,
  inferCap: number,
  cap: number,
  fallbackFirst: boolean,
): string[] {
  const model = matchTaxonomyTerms(modelValues, terms);
  if (model.length > 0) return model.slice(0, cap);
  const suggested = matchTaxonomyTerms(suggestedValues, terms);
  if (suggested.length > 0) return suggested.slice(0, cap);
  const inferred = inferTaxonomyTerms(corpus, terms, inferCap);
  if (inferred.length > 0) return inferred.slice(0, cap);
  return fallbackFirst && terms[0] ? [terms[0].id] : [];
}

export function taxonomyCorpus(title: string, summary: string, repos: string[], body: string): string {
  return [title, summary, ...repos, body].join("\n").toLowerCase();
}

export function normalizeGeneratedMarkdown(output: string, payload: z.infer<typeof payloadSchema>, profileId: string, taxonomy: Taxonomy, citations: Array<{ url?: string }> = []): string {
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
  const title = typeof fm.title === "string" && fm.title.trim() ? fm.title.trim() : payload.title;
  const strings = (value: unknown) => Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : [];
  const summary = typeof fm.summary === "string" && fm.summary.trim() ? fm.summary.trim().slice(0, 300) : payload.prompt.replace(/\s+/g, " ").trim().slice(0, 180) || title;
  const corpus = taxonomyCorpus(title, summary, payload.repos, body);
  const topics = resolveTaxonomyTerms(strings(fm.topics), payload.suggestedTopics, taxonomy.topics, corpus, 2, 2, true);
  const tags = resolveTaxonomyTerms(strings(fm.tags), payload.suggestedTags, taxonomy.tags, corpus, 3, 5, false);
  const source = typeof fm.source === "object" && fm.source !== null ? (fm.source as Record<string, unknown>) : {};
  const normalized = {
    slug: typeof fm.slug === "string" && fm.slug.trim() ? fm.slug.trim() : slugify(title),
    title,
    summary,
    topics,
    tags,
    language: fm.language === "en" ? "en" : "zh",
    status: "published",
    access: "free",
    published_at: typeof fm.published_at === "string" ? fm.published_at : new Date().toISOString(),
    recommended: false,
    source: {
      ...source,
      origin: "generated",
      profile: profileId,
      repos: payload.repos,
      references: [...new Set(citations.map((c) => c.url).filter((x): x is string => typeof x === "string" && /^https?:\/\//.test(x)))].slice(0, 50),
      generated_at: new Date().toISOString(),
    },
  };
  return `---\n${stringifyYaml(normalized).trim()}\n---\n\n${body.trim()}\n`;
}

export const generateArticleHandler: JobHandler<z.infer<typeof payloadSchema>, { slug: string; title: string }> = {
  type: "generate_article",
  payloadSchema,
  async execute(ctx) {
    const payload = ctx.payload;
    ctx.state.updateTopic(payload.topicId, { status: "running", latestJobId: ctx.job.id });
    const taxonomy = taxonomySummary();
    const adapter = getHarnessAdapter(ctx.profile.adapter);
    const staging = join(process.cwd(), ".data", "staging", ctx.job.id);
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    const result = await adapter.run({
      jobId: ctx.job.id,
      jobType: ctx.job.type,
      profile: ctx.profile,
      systemPrompt: articleSystemPrompt(taxonomy),
      userPrompt: `研究主题：${payload.title}\n\n研究要求：\n${payload.prompt}\n\n目标仓库：${payload.repos.join(", ") || "无"}\n建议主题：${payload.suggestedTopics.join(", ") || "无"}\n建议标签：${payload.suggestedTags.join(", ") || "无"}`,
      articleTitle: payload.title,
      repos: payload.repos,
      workingDir: staging,
      signal: ctx.signal,
      onLog: ctx.log,
    });
    if (ctx.signal.aborted) throw new Error("任务已取消或超时");
    const markdown = normalizeGeneratedMarkdown(result.outputText, payload, ctx.profile.id, taxonomy, result.citations ?? []);
    writeFileSync(join(staging, "index.md"), markdown);
    const published = await withContentPublishLock(async () => {
      const published = await publishStagedArticle(staging);
      const articles = await new ArticleStore().listArticles();
      ctx.state.syncSearchIndex(articles);
      return published;
    });
    ctx.state.updateTopic(payload.topicId, { status: "done", resultSlug: published.slug, latestJobId: ctx.job.id });
    ctx.log("info", `文章已发布：/articles/${published.slug}/`);
    return { slug: published.slug, title: published.title };
  },
};
