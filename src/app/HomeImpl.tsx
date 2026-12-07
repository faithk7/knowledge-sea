import Link from "next/link";
import { ArticleCard } from "../components/ArticleCard";
import { SearchForm } from "../components/SearchForm";
import { toMeta } from "../lib/meta";
import { featured } from "../lib/recommend";
import { getSite, labelMap } from "../lib/site";

const LATEST_LIMIT = 10;

export async function HomePageImpl({ starredSlugs }: { starredSlugs?: Set<string> } = {}) {
  const { articles, taxonomy } = await getSite();
  const index = articles.map((a) => ({ ...toMeta(a), starred: starredSlugs?.has(a.slug) ?? false }));
  const labels = labelMap([taxonomy.topics, taxonomy.tags]);
  const picks = featured(index);
  const picked = new Set(picks.map((a) => a.slug));
  const latest = index.filter((a) => !picked.has(a.slug)).slice(0, LATEST_LIMIT);

  return (
    <>
      <h1><span className="title-line">围绕开源软件与<span className="nowrap">编程</span> Agent</span><span className="title-line">的精选阅读</span></h1>
      <SearchForm />
      <p>
        <Link href="/search/">按主题和标签筛选，或浏览全部文章</Link>
      </p>

      {index.length === 0 ? (
        <p>暂时还没有已发布的文章。</p>
      ) : (
        <>
          <section aria-labelledby="featured">
            <h2 id="featured">精选</h2>
            <div className="list">
              {picks.map((a) => (
                <ArticleCard key={a.slug} article={a} labels={labels} />
              ))}
            </div>
          </section>
          {latest.length > 0 && (
            <section aria-labelledby="latest">
              <h2 id="latest">最新文章</h2>
              <div className="list">
                {latest.map((a) => (
                  <ArticleCard key={a.slug} article={a} labels={labels} />
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </>
  );
}
