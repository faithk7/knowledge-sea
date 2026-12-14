import { useEffect } from "react";
import { ExploreView } from "../../app/explore/ExploreView";

export function ExplorePage() {
  useEffect(() => { document.title = "探索与主题池 · KS"; }, []);
  return <ExploreView showTopicPool />;
}
