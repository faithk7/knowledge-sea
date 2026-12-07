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

function normalizeGeneratedMarkdown(output: string, payload: z.infer<typeof payloadSchema>, profileId: string, taxonomy: Taxonomy, citations: Array<{ url?: string }> = []): string {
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
  const validTopics = new Set(taxonomy.topics.map((t) => t.id));
  const validTags = new Set(taxonomy.tags.map((t) => t.id));
  const strings = (value: unknown) => Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : [];
  const modelTopics = strings(fm.topics).filter((id) => validTopics.has(id));
  const modelTags = strings(fm.tags).filter((id) => validTags.has(id));
  const fallbackTopics = payload.suggestedTopics.filter((id) => validTopics.has(id));
  const fallbackTags = payload.suggestedTags.filter((id) => validTags.has(id));
  const topics = [...new Set(modelTopics.length > 0 ? modelTopics : fallbackTopics.length > 0 ? fallbackTopics : [taxonomy.topics[0]!.id])].slice(0, 3);
  const tags = [...new Set(modelTags.length > 0 ? modelTags : fallbackTags)].slice(0, 5);
  const source = typeof fm.source === "object" && fm.source !== null ? (fm.source as Record<string, unknown>) : {};
  const normalized = {
    slug: typeof fm.slug === "string" && fm.slug.trim() ? fm.slug.trim() : slugify(title),
    title,
    summary: typeof fm.summary === "string" && fm.summary.trim() ? fm.summary.trim().slice(0, 300) : payload.prompt.replace(/\s+/g, " ").trim().slice(0, 180) || title,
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
