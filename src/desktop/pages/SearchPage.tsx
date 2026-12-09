import { useEffect } from "react";
import { SearchView } from "../../app/search/SearchView";
import { fetchArticles, fetchTaxonomy, getCachedArticlesAndTaxonomy, useApi } from "../api";

export function SearchPage() {
  const { data, error, loading } = useApi(async (signal) => {
    const [articles, taxonomy] = await Promise.all([fetchArticles(signal), fetchTaxonomy(signal)]);
    return { articles, taxonomy };
  }, [], { initialData: getCachedArticlesAndTaxonomy });

  useEffect(() => {
    document.title = "文章库 · KS";
  }, []);

  if (loading && !data) return <p role="status">加载中…</p>;
  if (error && !data) return <p className="error" role="alert">{error.message}</p>;
  if (!data) return null;

  const index = data.articles.articles;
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
        index={index}
        topics={data.taxonomy.topics.filter((term) => usedTopics.has(term.id))}
        tags={data.taxonomy.tags.filter((term) => usedTags.has(term.id))}
      />
    </>
  );
}
