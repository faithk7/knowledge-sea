import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { fetchGithubRepoTopics } from "../../harness/github-topics";
import { articleSystemPrompt } from "../../harness/prompts";
import { getHarnessAdapter } from "../../harness/registry";
import { ArticleStore } from "../../store/articles";
import { loadForJob, publishStagedArticle, taxonomySummary, withContentPublishLock } from "../../store/publish";
import { splitModelFrontmatter } from "../../content/frontmatter";
import type { Taxonomy } from "../../content/schema";
import { illustrateParagraphs, updateRepairCheckpointMarkdown } from "../paragraph-diagrams";
import { validateAndRepairMarkdown } from "../validation-repair";
import type { HarnessRequest } from "../../harness/types";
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

export type TaxonomyTerm = Taxonomy["topics"][number];

export function stableJobFingerprint(profile: HarnessRequest["profile"], job: { type: string; payloadJson: string }, extra: string[] = []): string {
  return createHash("sha256").update([profile.backend.id, profile.model, job.type, job.payloadJson, ...extra].join("\0")).digest("hex");
}

export function encodeRepairCheckpoint(markdown: string, newTerms: TaxonomyTerm[]): string {
  return JSON.stringify({ markdown, newTerms });
}

export function decodeRepairCheckpoint(source: string): { markdown: string; newTerms: TaxonomyTerm[] } | null {
  try {
    const parsed = JSON.parse(source) as { markdown?: unknown; newTerms?: unknown };
    if (typeof parsed.markdown !== "string" || !Array.isArray(parsed.newTerms)) return null;
    if (!parsed.newTerms.every((term): term is TaxonomyTerm =>
      Boolean(term && typeof term === "object" && typeof (term as TaxonomyTerm).id === "string" && typeof (term as TaxonomyTerm).label === "string"))) return null;
    return { markdown: parsed.markdown, newTerms: parsed.newTerms };
  } catch {
    return null;
  }
}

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

export const TAG_STOPWORDS = new Set([
  "ai", "llm", "llms", "tool", "tools", "app", "apps", "demo", "example", "examples", "sample",
  "tutorial", "guide", "docs", "doc", "documentation", "project", "repo", "repository", "code",
  "open-source", "opensource", "github", "awesome", "awesome-list", "hacktoberfest", "misc", "other",
  "test", "testing", "general", "study", "notes", "article", "blog", "ghost", "ghost-tag", "unknown",
  "todo", "wip", "software", "framework", "library", "dev", "developer", "development", "programming",
]);

export function normalizeTagCandidate(value: string): string | null {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized || null;
}

export function isStrongTag(value: string, topicIds: Iterable<string>): boolean {
  const candidate = normalizeTagCandidate(value);
  if (!candidate) return false;
  if (candidate.length < 2 || candidate.length > 28) return false;
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(candidate)) return false;
  if (candidate.split("-").length > 3) return false;
  if (/^v?\d/.test(candidate)) return false;
  if (TAG_STOPWORDS.has(candidate)) return false;
  return ![...topicIds].includes(candidate);
}

const LABEL_SEGMENTS: Record<string, string> = {
  mcp: "MCP",
  a2a: "A2A",
  grpc: "gRPC",
  wasm: "WASM",
  sdk: "SDK",
  api: "API",
  cli: "CLI",
  ui: "UI",
  rpc: "RPC",
  sse: "SSE",
  cdp: "CDP",
  llm: "LLM",
};

export function formatTagLabel(id: string): string {
  return id
    .split("-")
    .map((segment) => LABEL_SEGMENTS[segment] ?? `${segment.charAt(0).toUpperCase()}${segment.slice(1)}`)
    .join(" ");
}

function pushTag(tags: string[], id: string, cap = 5): boolean {
  if (tags.includes(id) || tags.length >= cap) return false;
  tags.push(id);
  return true;
}

export function resolveTagsWithTiers(
  modelTags: string[],
  suggestedTags: string[],
  githubTopics: string[],
  taxonomy: Taxonomy,
  corpus: string,
): { tags: string[]; newTerms: TaxonomyTerm[] } {
  const tags: string[] = [];
  const newTerms: TaxonomyTerm[] = [];
  const topicIds = taxonomy.topics.map((term) => term.id);
  const existingTagIds = new Set(taxonomy.tags.map((term) => term.id));
  const addNewTerm = (id: string) => {
    if (!newTerms.some((term) => term.id === id)) newTerms.push({ id, label: formatTagLabel(id) });
  };

  const modelMatches = matchTaxonomyTerms(modelTags, taxonomy.tags);
  const suggestedMatches = matchTaxonomyTerms(suggestedTags, taxonomy.tags);
  const githubMatches = matchTaxonomyTerms(githubTopics, taxonomy.tags);
  for (const id of [...modelMatches, ...suggestedMatches, ...githubMatches]) pushTag(tags, id);
  if (modelMatches.length + suggestedMatches.length === 0) {
    for (const id of inferTaxonomyTerms(corpus, taxonomy.tags, 3)) pushTag(tags, id);
  }

  for (const raw of githubTopics) {
    if (tags.length >= 5) break;
    const candidate = normalizeTagCandidate(raw);
    if (!candidate || tags.includes(candidate) || existingTagIds.has(candidate)) continue;
    if (!isStrongTag(candidate, topicIds)) continue;
    if (pushTag(tags, candidate)) addNewTerm(candidate);
  }

  let invented = 0;
  for (const raw of modelTags) {
    if (tags.length >= 5 || invented >= 3) break;
    const candidate = normalizeTagCandidate(raw);
    if (!candidate || tags.includes(candidate) || existingTagIds.has(candidate)) continue;
    if (!isStrongTag(candidate, topicIds)) continue;
    if (pushTag(tags, candidate)) {
      addNewTerm(candidate);
      invented += 1;
    }
  }

  return { tags, newTerms };
}

export function registerNewTaxonomyTags(root: string, newTerms: TaxonomyTerm[]): number {
  if (newTerms.length === 0) return 0;
  const taxonomyPath = join(root, "content", "taxonomy.yml");
  const taxonomy = taxonomySummary(root);
  const existing = new Set([...taxonomy.topics, ...taxonomy.tags].map((term) => term.id));
  const additions: TaxonomyTerm[] = [];
  for (const term of newTerms) {
    if (!existing.has(term.id) && !additions.some((addition) => addition.id === term.id)) additions.push(term);
  }
  if (additions.length === 0) return 0;
  const next = { topics: taxonomy.topics, tags: [...taxonomy.tags, ...additions] };
  const temporary = join(root, "content", `.taxonomy.yml.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, stringifyYaml(next));
    renameSync(temporary, taxonomyPath);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  return additions.length;
}

function looksLikeGeneratedPrompt(text: string): boolean {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.startsWith("请深入分析所关联的 GitHub 仓库")
    || normalized.includes("高密度可视化 + 可复现核心代码")
    || normalized.includes("写一篇面向开发者的");
}

function stripInlineMarkdown(line: string): string {
  return line
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/[*_~]+/g, "")
    .replace(/^\s*[-*+]\s+/, "")
    .replace(/^\s*\d+\.\s+/, "")
    .replace(/^\s*>\s?/, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractIntroSummary(rawSummary: unknown, body: string, title: string): string {
  if (typeof rawSummary === "string") {
    const cleaned = rawSummary.replace(/\s+/g, " ").trim();
    if (cleaned && !looksLikeGeneratedPrompt(cleaned)) return cleaned.slice(0, 300);
  }
  let inFence = false;
  const sentences: string[] = [];
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("```") || line.startsWith("~~~")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !line || line.startsWith("#") || line.startsWith("|") || /^[-*_]{3,}$/.test(line)) continue;
    const plain = stripInlineMarkdown(line);
    if (!plain || plain.length < 8) continue;
    if (/^先给结论[，,。]/.test(plain) && plain.length <= 24) continue;
    sentences.push(plain);
    if (sentences.join(" ").length >= 140) break;
  }
  const derived = sentences.join(" ").trim();
  if (derived) return derived.slice(0, 180);
  return title.trim().slice(0, 180);
}

export function normalizeGeneratedMarkdownDetailed(
  output: string,
  payload: z.infer<typeof payloadSchema>,
  profileId: string,
  taxonomy: Taxonomy,
  citations: Array<{ url?: string }> = [],
  githubTopics: string[] = [],
): { markdown: string; newTerms: TaxonomyTerm[] } {
  const { frontmatter: fm, body } = splitModelFrontmatter(output);
  const title = typeof fm.title === "string" && fm.title.trim() ? fm.title.trim() : payload.title;
  const strings = (value: unknown) => Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : [];
  const summary = extractIntroSummary(fm.summary, body, title);
  const corpus = taxonomyCorpus(title, summary, payload.repos, body);
  const topics = resolveTaxonomyTerms(strings(fm.topics), payload.suggestedTopics, taxonomy.topics, corpus, 2, 2, true);
  const tagResolution = resolveTagsWithTiers(strings(fm.tags), payload.suggestedTags, githubTopics, taxonomy, corpus);
  const source = typeof fm.source === "object" && fm.source !== null ? (fm.source as Record<string, unknown>) : {};
  const normalized = {
    slug: typeof fm.slug === "string" && fm.slug.trim() ? fm.slug.trim() : slugify(title),
    title,
    summary,
    topics,
    tags: tagResolution.tags,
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
  return { markdown: `---\n${stringifyYaml(normalized).trim()}\n---\n\n${body.trim()}\n`, newTerms: tagResolution.newTerms };
}

export function normalizeGeneratedMarkdown(output: string, payload: z.infer<typeof payloadSchema>, profileId: string, taxonomy: Taxonomy, citations: Array<{ url?: string }> = []): string {
  return normalizeGeneratedMarkdownDetailed(output, payload, profileId, taxonomy, citations).markdown;
}

export const generateArticleHandler: JobHandler<z.infer<typeof payloadSchema>, { slug: string; title: string }> = {
  type: "generate_article",
  payloadSchema,
  async execute(ctx) {
    const payload = ctx.payload;
    ctx.state.updateTopic(payload.topicId, { status: "running", latestJobId: ctx.job.id });
    const { articles, redirects, taxonomy } = await loadForJob(ctx.log);
    const articleSlugs = new Set([...articles.map((a) => a.slug), ...Object.keys(redirects)]);
    const adapter = getHarnessAdapter(ctx.profile.adapter);
    const staging = join(process.cwd(), ".data", "staging", ctx.job.id);
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    const fingerprint = stableJobFingerprint(ctx.profile, ctx.job);
    const request: HarnessRequest = {
      jobId: ctx.job.id,
      jobType: ctx.job.type,
      profile: ctx.profile,
      systemPrompt: articleSystemPrompt(taxonomy),
      userPrompt: `研究主题：${payload.title}\n\n研究要求：\n${payload.prompt}\n\n目标仓库：${payload.repos.join(", ") || "无"}\n建议主题：${payload.suggestedTopics.join(", ") || "无"}\n建议标签：${payload.suggestedTags.join(", ") || "无"}`,
      articleTitle: payload.title,
      repos: payload.repos,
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
      const githubTopics = await fetchGithubRepoTopics(payload.repos, ctx.signal);
      if (githubTopics.length > 0) request.userPrompt += `\nGitHub 仓库 Topics：${githubTopics.join(", ")}`;
      const result = await adapter.run(request);
      if (ctx.signal.aborted) throw new Error("任务已取消或超时");
      normalized = normalizeGeneratedMarkdownDetailed(result.outputText, payload, ctx.profile.id, taxonomy, result.citations ?? [], githubTopics);
    }
    const checkpoint = encodeRepairCheckpoint(normalized.markdown, normalized.newTerms);
    let markdown = await illustrateParagraphs(adapter, request, normalized.markdown, undefined, checkpoint);
    ctx.signal.throwIfAborted();
    markdown = await validateAndRepairMarkdown({
      adapter,
      request,
      stagingDir: staging,
      articleSlugs,
      mechanismDiagrams: { requireSection: payload.repos.length > 0 },
      markdown,
      source: updateRepairCheckpointMarkdown(checkpoint, markdown),
    });
    ctx.signal.throwIfAborted();
    writeFileSync(join(staging, "index.md"), markdown);
    const published = await withContentPublishLock(async () => {
      registerNewTaxonomyTags(process.cwd(), normalized.newTerms);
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
