import { Suspense } from "react";
import { toMeta } from "../lib/meta";
import { getSite } from "../lib/site";
import { SearchView } from "./search/SearchView";

export async function HomePageImpl({ starredSlugs }: { starredSlugs?: Set<string> } = {}) {
  const { articles, taxonomy } = await getSite();
  const index = articles.map((a) => ({ ...toMeta(a), starred: starredSlugs?.has(a.slug) ?? false }));
  const used = (key: "topics" | "tags") => new Set(index.flatMap((a) => a[key]));
  const usedTopics = used("topics");
  const usedTags = used("tags");

  return (
    <>
      <Suspense fallback={<p>正在加载文章列表…</p>}>
        <SearchView
          index={index}
          topics={taxonomy.topics.filter((t) => usedTopics.has(t.id))}
          tags={taxonomy.tags.filter((t) => usedTags.has(t.id))}
          basePath="/"
        />
      </Suspense>
    </>
  );
}
