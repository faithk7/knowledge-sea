import Link from "next/link";
import { formatDate } from "../lib/format";
import type { ArticleMeta } from "../lib/meta";
import { StarButton } from "./StarButton";
import { ArticleMenu } from "./MoreActions";
import { LIMITS, toSearchString, type Query } from "../lib/search";

type ArticleProps = {
  article: ArticleMeta;
  labels: Record<string, string>;
  basePath?: string;
  query?: Query;
};

function ArticleTags({ article, labels, basePath = "/", query }: ArticleProps) {
  const tagHref = (id: string) => {
    if (!query) return `${basePath}?tag=${encodeURIComponent(id)}`;
    const tags = query.tags.includes(id)
      ? query.tags.filter((tag) => tag !== id)
      : [...query.tags, id].slice(-LIMITS.terms);
    return basePath + toSearchString({ ...query, tags, page: 1 });
  };
  if (!article.tags.length) return null;
  return (
    <ul className="chips" aria-label="标签">
      {article.tags.map((id) => {
        const label = labels[id] ?? id;
        const active = Boolean(query?.tags.includes(id));
        return (
          <li key={id}>
            <Link
              href={tagHref(id)}
              aria-current={active ? "true" : undefined}
              title={active ? `取消按「${label}」筛选` : `按「${label}」筛选`}
            >
              {label}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

export function ArticleHeader({ article, labels, basePath = "/", loading }: ArticleProps & { loading?: boolean }) {
  const { source } = article;
  const generated = source?.origin === "generated";
  const repos = source?.repos ?? [];
  const references = source?.references?.length ?? 0;
  return (
    <header>
      <h1>{article.title}</h1>
      <p className="summary">{article.summary}</p>
      <p className="meta">
        {article.recommended && <span className="status-badge featured">精选</span>}
        <time dateTime={article.publishedAt} title={generated ? `AI 生成（${source.profile ?? "未知 Profile"}）` : undefined}>发布于 {formatDate(article.publishedAt)}</time>
        {article.updatedAt && <> · <time dateTime={article.updatedAt}>更新于 {formatDate(article.updatedAt)}</time></>}
      </p>
      {!loading && (
        <div className="meta article-sources">
          <span>{generated ? "AI 生成" : "手动编写"}</span>
          {repos.length > 0 && <span>仓库：{repos.map((repo) => (
            <a key={repo} href={repo} target="_blank" rel="noopener noreferrer">{repo.replace(/^https?:\/\//, "")}</a>
          ))}</span>}
          {references > 0 && <span>参考来源 {references} 个</span>}
        </div>
      )}
      <ArticleTags article={article} labels={labels} basePath={basePath} />
    </header>
  );
}

export function ArticleCard({ article, labels, basePath, query }: ArticleProps) {
  return (
    <article className="card" lang={article.language === "zh" ? "zh-CN" : "en"}>
      <div className="card-top">
        <h3><Link href={`/articles/${article.slug}/`}>{article.title}</Link></h3>
        <div className="card-actions">
          <StarButton slug={article.slug} initial={article.starred} />
          <ArticleMenu slug={article.slug} title={article.title} />
        </div>
      </div>
      <p>{article.summary}</p>
      <div className="meta">
        {article.recommended && <span className="status-badge featured">精选</span>}
        <time dateTime={article.publishedAt}>{formatDate(article.publishedAt)}</time>
        {article.updatedAt && <time dateTime={article.updatedAt}>更新 {formatDate(article.updatedAt)}</time>}
        <ArticleTags article={article} labels={labels} basePath={basePath} query={query} />
      </div>
    </article>
  );
}
