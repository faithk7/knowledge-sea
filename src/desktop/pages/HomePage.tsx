import { useEffect, useState } from "react";
import { SearchView } from "../../app/search/SearchView";
import { ARTICLE_DELETED_EVENT } from "../../components/DeleteArticleButton";
import { fetchArticles, fetchTaxonomy, getCachedArticlesAndTaxonomy, removeArticleFromApiCache, useApi } from "../api";

export function HomePage({ basePath = "/" }: { basePath?: string }) {
  const { data, error, loading } = useApi(async (signal) => {
    const [articles, taxonomy] = await Promise.all([fetchArticles(signal), fetchTaxonomy(signal)]);
    return { articles, taxonomy };
  }, [], { initialData: getCachedArticlesAndTaxonomy });
  const [deletedSlugs, setDeletedSlugs] = useState<string[]>([]);

  useEffect(() => {
    document.title = basePath === "/" ? "KS" : "文章库 · KS";
  }, [basePath]);

  useEffect(() => {
    const onDeleted = (event: Event) => {
      const slug = (event as CustomEvent<{ slug?: unknown }>).detail?.slug;
      if (typeof slug !== "string" || !slug) return;
      removeArticleFromApiCache(slug);
      setDeletedSlugs((current) => current.includes(slug) ? current : [...current, slug]);
    };
    window.addEventListener(ARTICLE_DELETED_EVENT, onDeleted);
    return () => window.removeEventListener(ARTICLE_DELETED_EVENT, onDeleted);
  }, []);

  if (loading && !data) return <p role="status">加载中…</p>;
  if (error && !data) return <p className="error" role="alert">{error.message}</p>;
  if (!data) return null;

  const deleted = new Set(deletedSlugs);
  const index = data.articles.articles.filter((article) => !deleted.has(article.slug));
  const used = (key: "topics" | "tags") => new Set(index.flatMap((article) => article[key]));
  const usedTopics = used("topics");
  const usedTags = used("tags");

  return (
    <>
      <SearchView
        index={index}
        topics={data.taxonomy.topics.filter((term) => usedTopics.has(term.id))}
        tags={data.taxonomy.tags.filter((term) => usedTags.has(term.id))}
        basePath={basePath}
      />
    </>
  );
}
