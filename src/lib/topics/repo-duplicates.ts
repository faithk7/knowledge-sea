import { repoNameFromUrl } from "../harness/mcp";
import type { Job, Topic } from "../store/types";

type ArticleLike = { slug: string; title: string; source?: { repos?: string[] } | null };

export type ArticleRepoConflict = {
  repoName: string;
  duplicateRepo: string;
  existingArticle: { slug: string; title: string };
};

export type JobRepoConflict = {
  repoName: string;
  duplicateRepo: string;
  existingJob: { id: string; status: Job["status"] };
};

export type TopicRepoConflict = {
  repoName: string;
  duplicateRepo: string;
  existingTopic: { id: string; title: string };
};

const canonicalRepoUrl = (name: string) => `https://github.com/${name}`;

export function normalizeRepoNames(repos: readonly string[]): string[] {
  const names: string[] = [];
  for (const repo of repos) {
    const name = repoNameFromUrl(repo);
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

function overlap(wanted: readonly string[], candidates: readonly string[]): string | null {
  return wanted.find((name) => candidates.includes(name)) ?? null;
}

function conflict<T>(repoName: string, key: string, value: T) {
  return { repoName, duplicateRepo: canonicalRepoUrl(repoName), [key]: value };
}

export function findPublishedArticleRepoConflict(
  articles: readonly ArticleLike[],
  repos: readonly string[],
): ArticleRepoConflict | null {
  const wanted = normalizeRepoNames(repos);
  if (wanted.length === 0) return null;
  for (const article of articles) {
    const match = overlap(wanted, normalizeRepoNames(article.source?.repos ?? []));
    if (match) {
      return conflict(match, "existingArticle", { slug: article.slug, title: article.title }) as ArticleRepoConflict;
    }
  }
  return null;
}

function jobPayloadRepos(payloadJson: string): string[] {
  try {
    const payload = JSON.parse(payloadJson) as { repos?: unknown };
    return Array.isArray(payload.repos) ? payload.repos.filter((repo): repo is string => typeof repo === "string") : [];
  } catch {
    return [];
  }
}

function jobPayloadTopicId(payloadJson: string): string | null {
  try {
    const payload = JSON.parse(payloadJson) as { topicId?: unknown };
    return typeof payload.topicId === "string" ? payload.topicId : null;
  } catch {
    return null;
  }
}

export function findActiveGenerateJobRepoConflict(
  jobs: readonly Job[],
  repos: readonly string[],
  excludeTopicId?: string,
): JobRepoConflict | null {
  const wanted = normalizeRepoNames(repos);
  if (wanted.length === 0) return null;
  for (const job of jobs) {
    if (job.type !== "generate_article" || (job.status !== "queued" && job.status !== "running")) continue;
    if (excludeTopicId && jobPayloadTopicId(job.payloadJson) === excludeTopicId) continue;
    const match = overlap(wanted, normalizeRepoNames(jobPayloadRepos(job.payloadJson)));
    if (match) {
      return conflict(match, "existingJob", { id: job.id, status: job.status }) as JobRepoConflict;
    }
  }
  return null;
}

export function findBacklogTopicRepoConflict(
  topics: readonly Topic[],
  repos: readonly string[],
): TopicRepoConflict | null {
  const wanted = normalizeRepoNames(repos);
  if (wanted.length === 0) return null;
  for (const topic of topics) {
    if (topic.status !== "backlog") continue;
    const match = overlap(wanted, normalizeRepoNames(topic.repos));
    if (match) {
      return conflict(match, "existingTopic", { id: topic.id, title: topic.title }) as TopicRepoConflict;
    }
  }
  return null;
}

export function articleConflictBody(conflict: ArticleRepoConflict) {
  return {
    error: `仓库 ${conflict.repoName} 已生成文章《${conflict.existingArticle.title}》，请直接阅读或使用改写功能`,
    duplicateRepo: conflict.duplicateRepo,
    existingArticle: conflict.existingArticle,
  };
}

export function jobConflictBody(conflict: JobRepoConflict) {
  return {
    error: `仓库 ${conflict.repoName} 已在生成队列中（任务状态：${conflict.existingJob.status}），请查看队列任务`,
    duplicateRepo: conflict.duplicateRepo,
    existingJob: conflict.existingJob,
  };
}

export function topicConflictBody(conflict: TopicRepoConflict) {
  return {
    error: `仓库 ${conflict.repoName} 已在待研究主题《${conflict.existingTopic.title}》中，请勿重复保存`,
    duplicateRepo: conflict.duplicateRepo,
    existingTopic: conflict.existingTopic,
  };
}
