import type { Metadata } from "next";
import { ExploreView } from "./ExploreView";

export const metadata: Metadata = { title: "探索与主题池" };

export default function ExplorePage() {
  return <ExploreView showTopicPool />;
}
