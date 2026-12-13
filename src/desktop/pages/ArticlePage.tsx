import Link from "next/link";
import { useEffect } from "react";
import { ArticleCard, ArticleHeader } from "../../components/ArticleCard";
import { ArticleToc } from "../../components/ArticleToc";
import { ArticleWorkbench } from "../../components/ArticleWorkbench";
import { StickyArticleTitle } from "../../components/StickyArticleTitle";
import { fetchArticle, fetchTaxonomy, getCached, getCachedMetaBySlug, useApi, type ArticleResponse, type TaxonomyResponse } from "../api";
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
  const cachedMeta = !data ? getCachedMetaBySlug(slug) : undefined;
  const cachedTaxonomy = !data ? getCached<TaxonomyResponse>("/api/taxonomy/") : undefined;

  useEffect(() => {
    if (!response) {
      if (cachedMeta) document.title = `${cachedMeta.title} · KS`;
      return;
    }
    if ("redirect" in response) {
      document.title = "页面已移动 · KS";
      navigate(`/articles/${response.redirect.to}/`, { replace: true });
      return;
    }
    document.title = `${response.article.title} · KS`;
  }, [response, cachedMeta]);

  if (!data && cachedMeta && !error) {
    const previewLabels = Object.fromEntries(
      (cachedTaxonomy?.tags ?? []).map((term) => [term.id, term.label]),
    );
    return (
      <article lang={cachedMeta.language === "zh" ? "zh-CN" : "en"}>
        <StickyArticleTitle key={slug} title={cachedMeta.title} />
        <ArticleHeader article={cachedMeta} labels={previewLabels} loading />
        {loading && (
          <div className="article-body-skeleton" role="status" aria-label="正在加载正文">
            <span className="skeleton-line wide" />
            <span className="skeleton-line" />
            <span className="skeleton-line short" />
          </div>
        )}
      </article>
    );
  }

  if (loading && !data) return <p role="status">加载中…</p>;
  if (error && !data) {
    return (
      <div className="empty-state">
        <h1>找不到这篇文章</h1>
        <p>{error.message}。<Link href="/">浏览全部文章</Link></p>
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
  const labels = Object.fromEntries(data.taxonomy.tags.map((term) => [term.id, term.label]));

  return (
    <>
      <article className={article.headings.length ? "article-with-toc" : undefined} lang={article.language === "zh" ? "zh-CN" : "en"}>
        <StickyArticleTitle key={article.slug} title={article.title} />
        <ArticleHeader article={{ ...article, starred }} labels={labels} />
        {article.headings.length > 0 && (
          <ArticleToc headings={article.headings} language={article.language} />
        )}
        <div className="article-reading">
          <ArticleWorkbench slug={article.slug} html={article.html} articleTitle={article.title} />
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
