import { useEffect } from "react";
import { QueueView } from "../../app/queue/QueueView";
import { fetchArticles, useApi } from "../api";

export function QueuePage() {
  const { data, error, loading } = useApi((signal) => fetchArticles(signal), [], { cacheKey: "/api/articles/" });

  useEffect(() => {
    document.title = "任务队列 · KS";
  }, []);

  const articleTitles = Object.fromEntries((data?.articles ?? []).map(({ slug, title }) => [slug, title]));

  return (
    <>
      <h1>任务队列</h1>
      <noscript><p>查看任务队列需要启用 JavaScript。</p></noscript>
      {loading && !data && <p className="hint" role="status">加载文章索引…</p>}
      {error && !data && <p className="error" role="alert">{error.message}</p>}
      <QueueView articleTitles={articleTitles} />
    </>
  );
}
