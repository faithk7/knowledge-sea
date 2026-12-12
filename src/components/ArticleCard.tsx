import Link from "next/link";
import { formatDate } from "../lib/format";
import type { ArticleMeta } from "../lib/meta";
import { StarButton } from "./StarButton";
import { DeleteArticleButton } from "./DeleteArticleButton";

type ArticleProps = {
  article: ArticleMeta;
  labels: Record<string, string>;
};

function ArticleTags({ article, labels, basePath = "/" }: ArticleProps & { basePath?: string }) {
  if (!article.tags.length) return null;
  return (
    <ul className="chips" aria-label="标签">
      {article.tags.map((id) => (
        <li key={id}>
          <Link href={`${basePath}?tag=${encodeURIComponent(id)}`}>{labels[id] ?? id}</Link>
        </li>
      ))}
    </ul>
  );
}

export function ArticleHeader({ article, labels, basePath = "/", loading }: ArticleProps & { basePath?: string; loading?: boolean }) {
  const { source } = article;
  const generated = source?.origin === "generated";
  const repos = source?.repos ?? [];
  const references = source?.references?.length ?? 0;
  return (
    <header>
      <h1>{article.title}</h1>
      <p className="summary">{article.summary}</p>
      <p className="meta">
        <time dateTime={article.publishedAt} title={generated ? `AI 生成（${source.profile ?? "未知 Profile"}）` : undefined}>发布于 {formatDate(article.publishedAt)}</time>
        {article.updatedAt && <> · <time dateTime={article.updatedAt}>更新于 {formatDate(article.updatedAt)}</time></>}
      </p>
      {!loading && (
        <div className="meta article-sources">
          {generated ? <span className="sr-only">AI 生成</span> : <span>手动编写</span>}
          {repos.length > 0 && <span>仓库：{repos.map((repo) => (
            <a key={repo} href={repo} target="_blank" rel="noopener noreferrer">{repo.replace(/^https?:\/\//, "")}</a>
          ))}</span>}
          {references > 0 && <span>参考来源 {references} 个</span>}
          <StarButton slug={article.slug} initial={article.starred} />
          <DeleteArticleButton slug={article.slug} title={article.title} redirectTo={basePath} />
        </div>
      )}
      <ArticleTags article={article} labels={labels} basePath={basePath} />
    </header>
  );
}

export function ArticleCard({ article, labels }: ArticleProps) {
  return (
    <article className="card" lang={article.language === "zh" ? "zh-CN" : "en"}>
      <h3>
        <Link href={`/articles/${article.slug}/`}>{article.title}</Link>
      </h3>
      <p>{article.summary}</p>
      <div className="meta">
        {article.recommended && <span>精选</span>}
        <time dateTime={article.publishedAt}>{formatDate(article.publishedAt)}</time>
        {article.updatedAt && <time dateTime={article.updatedAt}>更新 {formatDate(article.updatedAt)}</time>}
        <StarButton slug={article.slug} initial={article.starred ?? false} />
        <DeleteArticleButton slug={article.slug} title={article.title} />
        {article.source?.origin !== "generated" && <span>手动编写</span>}
        <ArticleTags article={article} labels={labels} />
      </div>
    </article>
  );
}
