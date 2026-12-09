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
  return Math.max(timeMs(a.publishedAt), timeMs(a.updatedAt));
}

/** 最近更新从新到旧；缺失更新时按发布时间，再按生成时间与 slug 稳定排序 */
export function byNewest(a: ArticleMeta, b: ArticleMeta): number {
  const effective = effectiveTimeMs(b) - effectiveTimeMs(a);
  if (effective !== 0) return effective;
  const published = timeMs(b.publishedAt) - timeMs(a.publishedAt);
  if (published !== 0) return published;
  const generated = timeMs(b.source?.generated_at) - timeMs(a.source?.generated_at);
  if (generated !== 0) return generated;
  return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
}

export function toMeta<T extends ArticleMeta>(a: T): ArticleMeta {
  const { slug, title, summary, topics, tags, language, publishedAt, recommended, related, updatedAt, source, starred, plainText } = a;
  return { slug, title, summary, topics, tags, language, publishedAt, recommended, related, updatedAt, source, starred, plainText };
}
