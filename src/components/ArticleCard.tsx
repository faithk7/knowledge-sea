import Link from "next/link";
import { formatDate } from "../lib/format";
import type { ArticleMeta } from "../lib/meta";
import { StarButton } from "./StarButton";
import { DeleteArticleButton } from "./DeleteArticleButton";

export function ArticleCard({
  article,
  labels,
}: {
  article: ArticleMeta;
  labels: Record<string, string>;
}) {
  const terms = [
    ...article.topics.map((id) => ({ id, param: "topic" })),
    ...article.tags.map((id) => ({ id, param: "tag" })),
  ];
  return (
    <article className="card" lang={article.language === "zh" ? "zh-CN" : "en"}>
      <h3>
        <Link href={`/articles/${article.slug}/`}>{article.title}</Link>
      </h3>
      <p>{article.summary}</p>
      <div className="meta">
        <time dateTime={article.publishedAt}>{formatDate(article.publishedAt)}</time>
        {article.updatedAt && <time dateTime={article.updatedAt}>更新 {formatDate(article.updatedAt)}</time>}
        <StarButton slug={article.slug} initial={article.starred ?? false} />
        <DeleteArticleButton slug={article.slug} title={article.title} />
        <span>{article.source?.origin === "generated" ? "AI 生成" : "手动编写"}{article.source?.repos?.length ? ` · ${article.source.repos.length} 个仓库` : ""}</span>
        {terms.length > 0 && (
          <ul className="chips" aria-label="主题与标签">
            {terms.map((t) => (
              <li key={`${t.param}:${t.id}`}>
                <Link href={`/search/?${t.param}=${encodeURIComponent(t.id)}`}>
                  {labels[t.id] ?? t.id}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </article>
  );
}
