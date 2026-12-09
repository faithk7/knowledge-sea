import { useEffect } from "react";
import { ExploreView } from "../../app/explore/ExploreView";
import { QueueView } from "../../app/queue/QueueView";
import { fetchArticles, useApi } from "../api";

export function QueuePage({ defaultExploreOpen = false }: { defaultExploreOpen?: boolean }) {
  const { data, error, loading } = useApi((signal) => fetchArticles(signal), [], { cacheKey: "/api/articles/" });

  useEffect(() => {
    document.title = defaultExploreOpen ? "队列与探索 · KS" : "任务队列 · KS";
  }, [defaultExploreOpen]);

  const articleTitles = Object.fromEntries((data?.articles ?? []).map(({ slug, title }) => [slug, title]));

  return (
    <>
      <h1>任务队列</h1>
      <noscript><p>查看任务队列需要启用 JavaScript。</p></noscript>
      {loading && !data && <p className="hint" role="status">加载文章索引…</p>}
      {error && !data && <p className="error" role="alert">{error.message}</p>}
      <QueueView articleTitles={articleTitles} />

      <details className="collapsible-explore" open={defaultExploreOpen || undefined}>
        <summary>
          <span className="collapsible-explore-title">探索新主题</span>
          <span className="collapsible-explore-hint">提交 GitHub 仓库或自定义研究任务</span>
        </summary>
        <div className="collapsible-explore-body">
          <ExploreView />
        </div>
      </details>
    </>
  );
}
