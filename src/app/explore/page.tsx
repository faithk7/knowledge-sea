import type { Metadata } from "next";
import { QueueView } from "../queue/QueueView";
import { loadContent } from "../../lib/content/load";
import { ExploreView } from "./ExploreView";

export const metadata: Metadata = { title: "队列与探索" };

export default async function ExplorePage() {
  const articleTitles = process.env.NEXT_PUBLIC_LOCAL_SERVICE === "1"
    ? Object.fromEntries((await loadContent()).articles.map(({ slug, title }) => [slug, title]))
    : {};
  return (
    <>
      <h1>任务队列</h1>
      <noscript><p>查看任务队列与探索需要启用 JavaScript。</p></noscript>
      <QueueView articleTitles={articleTitles} />

      <details className="collapsible-explore" open>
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
