import Link from "next/link";
import { useEffect, useState } from "react";
import { ArticleCard } from "../../components/ArticleCard";
import { ARTICLE_DELETED_EVENT } from "../../components/DeleteArticleButton";
import { SearchForm } from "../../components/SearchForm";
import { featured } from "../../lib/recommend";
import { fetchArticles, fetchTaxonomy, getCachedArticlesAndTaxonomy, removeArticleFromApiCache, useApi } from "../api";

const LATEST_LIMIT = 10;

export function HomePage() {
  const [deletedSlugs, setDeletedSlugs] = useState<ReadonlySet<string>>(() => new Set());
  const { data, error, loading } = useApi(async (signal) => {
    const [articles, taxonomy] = await Promise.all([fetchArticles(signal), fetchTaxonomy(signal)]);
    return { articles, taxonomy };
  }, [], { initialData: getCachedArticlesAndTaxonomy });

  useEffect(() => {
    document.title = "KS";
    const onDeleted = (event: Event) => {
      const slug = (event as CustomEvent<{ slug?: unknown }>).detail?.slug;
      if (typeof slug !== "string") return;
      removeArticleFromApiCache(slug);
      setDeletedSlugs((current) => {
        if (current.has(slug)) return current;
        const next = new Set(current);
        next.add(slug);
        return next;
      });
    };
    window.addEventListener(ARTICLE_DELETED_EVENT, onDeleted);
    return () => window.removeEventListener(ARTICLE_DELETED_EVENT, onDeleted);
  }, []);

  if (loading && !data) return <p role="status">加载中…</p>;
  if (error && !data) return <p className="error" role="alert">{error.message}</p>;
  if (!data) return null;

  const index = data.articles.articles.filter((article) => !deletedSlugs.has(article.slug));
  const labels = Object.fromEntries([...data.taxonomy.topics, ...data.taxonomy.tags].map((term) => [term.id, term.label]));
  const picks = featured(index);
  const picked = new Set(picks.map((article) => article.slug));
  const latest = index.filter((article) => !picked.has(article.slug)).slice(0, LATEST_LIMIT);

  return (
    <>
      <h1><span className="title-line">围绕开源软件与<span className="nowrap">编程</span> Agent</span><span className="title-line">的精选阅读</span></h1>
      <SearchForm />
      <p>
        <Link href="/search/">按主题和标签筛选，或浏览全部文章</Link>
      </p>

      {index.length === 0 ? (
        <p>暂时还没有已发布的文章。</p>
      ) : (
        <>
          <section aria-labelledby="featured">
            <h2 id="featured">精选</h2>
            <div className="list">
              {picks.map((article) => (
                <ArticleCard key={article.slug} article={article} labels={labels} />
              ))}
            </div>
          </section>
          {latest.length > 0 && (
            <section aria-labelledby="latest">
              <h2 id="latest">最新文章</h2>
              <div className="list">
                {latest.map((article) => (
                  <ArticleCard key={article.slug} article={article} labels={labels} />
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </>
  );
}
