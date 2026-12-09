import { useEffect, useState } from "react";
import { SearchView } from "../../app/search/SearchView";
import { ARTICLE_DELETED_EVENT } from "../../components/DeleteArticleButton";
import { fetchArticles, fetchTaxonomy, getCachedArticlesAndTaxonomy, removeArticleFromApiCache, useApi } from "../api";

export function SearchPage() {
  const [deletedSlugs, setDeletedSlugs] = useState<ReadonlySet<string>>(() => new Set());
  const [deletionVersion, setDeletionVersion] = useState(0);
  const { data, error, loading } = useApi(async (signal) => {
    const [articles, taxonomy] = await Promise.all([fetchArticles(signal), fetchTaxonomy(signal)]);
    return { articles, taxonomy };
  }, [], { initialData: getCachedArticlesAndTaxonomy });

  useEffect(() => {
    document.title = "文章库 · KS";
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
      setDeletionVersion((version) => version + 1);
    };
    window.addEventListener(ARTICLE_DELETED_EVENT, onDeleted);
    return () => window.removeEventListener(ARTICLE_DELETED_EVENT, onDeleted);
  }, []);

  if (loading && !data) return <p role="status">加载中…</p>;
  if (error && !data) return <p className="error" role="alert">{error.message}</p>;
  if (!data) return null;

  const index = data.articles.articles.filter((article) => !deletedSlugs.has(article.slug));
  const used = (key: "topics" | "tags") => new Set(index.flatMap((article) => article[key]));
  const usedTopics = used("topics");
  const usedTags = used("tags");

  return (
    <>
      <h1>文章库</h1>
      <noscript>
        <p>搜索与筛选需要启用 JavaScript。你也可以从首页浏览最新文章。</p>
      </noscript>
      <SearchView
        key={deletionVersion}
        index={index}
        topics={data.taxonomy.topics.filter((term) => usedTopics.has(term.id))}
        tags={data.taxonomy.tags.filter((term) => usedTags.has(term.id))}
      />
    </>
  );
}
