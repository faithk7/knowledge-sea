import { useEffect } from "react";
import { ExploreView } from "../../app/explore/ExploreView";

export function ExplorePage() {
  useEffect(() => {
    document.title = "探索 · KS";
  }, []);

  return (
    <>
      <h1>探索新主题</h1>
      <noscript><p>创建研究任务需要启用 JavaScript。</p></noscript>
      <ExploreView />
    </>
  );
}
