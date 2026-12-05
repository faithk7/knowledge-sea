import type { Metadata } from "next";
import { ExploreView } from "./ExploreView";

export const metadata: Metadata = { title: "探索" };

export default function ExplorePage() {
  return (
    <>
      <h1>探索新主题</h1>
      <noscript><p>创建研究任务需要启用 JavaScript。</p></noscript>
      <ExploreView />
    </>
  );
}
