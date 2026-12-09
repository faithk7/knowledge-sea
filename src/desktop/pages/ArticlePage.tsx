import Link from "next/link";
import { useEffect } from "react";
import { ArticleCard } from "../../components/ArticleCard";
import { ArticleWorkbench } from "../../components/ArticleWorkbench";
import { DeleteArticleButton } from "../../components/DeleteArticleButton";
import { StarButton } from "../../components/StarButton";
import { formatDate } from "../../lib/format";
import { fetchArticle, fetchTaxonomy, getCached, useApi, type ArticleResponse, type TaxonomyResponse } from "../api";
import { navigate } from "../router";

export function ArticlePage({ slug }: { slug: string }) {
  const { data, error, loading } = useApi(async (signal) => {
    const [articleResponse, taxonomy] = await Promise.all([fetchArticle(slug, signal), fetchTaxonomy(signal)]);
    return { articleResponse, taxonomy };
  }, [slug], {
    initialData: () => {
      const articleResponse = getCached<ArticleResponse>(`/api/articles/${encodeURIComponent(slug)}/`);
      const taxonomy = getCached<TaxonomyResponse>("/api/taxonomy/");
      return articleResponse && taxonomy ? { articleResponse, taxonomy } : undefined;
    },
  });

  const response = data?.articleResponse;

  useEffect(() => {
    if (!response) return;
    if ("redirect" in response) {
      document.title = "页面已移动 · KS";
      navigate(`/articles/${response.redirect.to}/`, { replace: true });
      return;
    }
    document.title = `${response.article.title} · KS`;
  }, [response]);

  if (loading && !data) return <p role="status">加载中…</p>;
  if (error && !data) {
    return (
      <div className="empty-state">
        <h1>找不到这篇文章</h1>
        <p>{error.message}。<Link href="/search/">浏览全部文章</Link></p>
      </div>
    );
  }
  if (!data || !response) return null;

  if ("redirect" in response) {
    const to = `/articles/${response.redirect.to}/`;
    return (
      <>
        <h1>页面已移动</h1>
        <p>这篇文章已移到 <Link href={to}>{to}</Link>。</p>
      </>
    );
  }

  const { article, related, starred } = response;
  const labels = Object.fromEntries([...data.taxonomy.topics, ...data.taxonomy.tags].map((term) => [term.id, term.label]));

  return (
    <>
      <article className={article.headings.length ? "article-with-toc" : undefined} lang={article.language === "zh" ? "zh-CN" : "en"}>
        <header>
          <h1>{article.title}</h1>
          <p className="summary">{article.summary}</p>
          <p className="meta">
            <time dateTime={article.publishedAt}>发布于 {formatDate(article.publishedAt)}</time>
            {article.updatedAt && (
              <>
                {" · "}
                <time dateTime={article.updatedAt}>更新于 {formatDate(article.updatedAt)}</time>
              </>
            )}
          </p>
          <p className="meta">
            来源：{article.source?.origin === "generated" ? `AI 生成（${article.source.profile ?? "未知 Profile"}）` : "手动编写"}
            {article.source?.repos?.length ? <> · 仓库：{article.source.repos.map((repo) => <a key={repo} href={repo}>{repo.replace(/^https?:\/\//, "")}</a>)}</> : null}
            {article.source?.references?.length ? <> · 参考来源 {article.source.references.length} 个</> : null}
            {" · "}<StarButton slug={article.slug} initial={starred} />
            {" · "}<DeleteArticleButton slug={article.slug} title={article.title} redirectTo="/search/" />
          </p>
          <ul className="chips" aria-label="主题与标签">
            {[
              ...article.topics.map((id) => ["topic", id] as const),
              ...article.tags.map((id) => ["tag", id] as const),
            ].map(([param, id]) => (
              <li key={`${param}:${id}`}>
                <Link href={`/search/?${param}=${encodeURIComponent(id)}`}>{labels[id] ?? id}</Link>
              </li>
            ))}
          </ul>
        </header>
        {article.headings.length > 0 && (
          <nav className="article-toc" aria-labelledby="article-toc-title">
            <p id="article-toc-title">{article.language === "zh" ? "目录" : "Contents"}</p>
            <ul>
              {article.headings.map(({ id, text, depth }) => (
                <li key={id} style={{ paddingInlineStart: `${(depth - 2) * 0.65}rem` }}>
                  <a href={`#${id}`}>{text}</a>
                </li>
              ))}
            </ul>
          </nav>
        )}
        <div className="article-reading">
          <ArticleWorkbench slug={article.slug} html={article.html} />
        </div>
      </article>

      {related.length > 0 && (
        <section className="article-related" aria-labelledby="related">
          <h2 id="related">相关阅读</h2>
          <div className="list">
            {related.map((item) => (
              <ArticleCard key={item.slug} article={item} labels={labels} />
            ))}
          </div>
        </section>
      )}
    </>
  );
}
