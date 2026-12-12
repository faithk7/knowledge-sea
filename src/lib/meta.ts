import type { FrontMatter } from "./content/schema";

export type ArticleMeta = {
  slug: string;
  title: string;
  summary: string;
  topics: string[];
  tags: string[];
  language: "zh" | "en";
  publishedAt: string;
  recommended: boolean;
  related: string[];
  updatedAt?: string | null;
  source?: FrontMatter["source"];
  starred?: boolean;
  plainText?: string;
};

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

function timeMs(value: string | null | undefined): number {
  if (!value) return 0;
  const raw = value.trim();
  const ms = Date.parse(DATE_ONLY.test(raw) ? `${raw}T00:00:00Z` : raw);
  return Number.isNaN(ms) ? 0 : ms;
}

function effectiveTimeMs(a: ArticleMeta): number {
  const added = a.source?.generated_at ?? a.publishedAt;
  return Math.max(timeMs(added), timeMs(a.updatedAt));
}

/** 最近添加或更新的文章排在前面，时间相同时按 slug 排序。 */
export function byNewest(a: ArticleMeta, b: ArticleMeta): number {
  const effective = effectiveTimeMs(b) - effectiveTimeMs(a);
  if (effective !== 0) return effective;
  return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
}

export function toMeta<T extends ArticleMeta>(a: T): ArticleMeta {
  const { slug, title, summary, topics, tags, language, publishedAt, recommended, related, updatedAt, source, starred, plainText } = a;
  return { slug, title, summary, topics, tags, language, publishedAt, recommended, related, updatedAt, source, starred, plainText };
}
