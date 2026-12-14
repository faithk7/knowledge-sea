import { Suspense } from "react";
import { toMeta } from "../../lib/meta";
import { getSite } from "../../lib/site";
import { SearchView } from "./SearchView";


export async function SearchPageImpl({ starredSlugs }: { starredSlugs?: Set<string> } = {}) {
  const { articles, taxonomy } = await getSite();
  const index = articles.map((article) => ({ ...toMeta(article), starred: starredSlugs?.has(article.slug) }));
  const used = (key: "topics" | "tags") => new Set(index.flatMap((a) => a[key]));
  const usedTopics = used("topics");
  const usedTags = used("tags");

  return (
    <>
      <noscript>
        <p>搜索与筛选需要启用 JavaScript。你也可以从首页浏览最新文章。</p>
      </noscript>
      <Suspense fallback={<p>加载中…</p>}>
        <SearchView
          index={index}
          basePath="/search/"
          topics={taxonomy.topics.filter((t) => usedTopics.has(t.id))}
          tags={taxonomy.tags.filter((t) => usedTags.has(t.id))}
        />
      </Suspense>
    </>
  );
}
