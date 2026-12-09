"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { ArticleCard } from "../../components/ArticleCard";
import { ARTICLE_DELETED_EVENT } from "../../components/DeleteArticleButton";
import { SearchForm } from "../../components/SearchForm";
import type { ArticleMeta } from "../../lib/meta";
import { featured } from "../../lib/recommend";
import { parseQuery, searchArticles, toSearchString } from "../../lib/search";

type Term = { id: string; label: string };
type ServerResult = { items: ArticleMeta[]; total: number; page: number; pageCount: number };

export function SearchView({
  index,
  topics,
  tags,
  basePath = "/",
  showFeaturedWhenUnfiltered = false,
}: {
  index: ArticleMeta[];
  topics: Term[];
  tags: Term[];
  basePath?: string;
  showFeaturedWhenUnfiltered?: boolean;
}) {
  const router = useRouter();
  const params = useSearchParams();
  const query = parseQuery(new URLSearchParams(params.toString()));
  const fallback = searchArticles(index, query);
  const [server, setServer] = useState<ServerResult | null>(null);
  const [refreshIndex, setRefreshIndex] = useState(0);
  const local = process.env.NEXT_PUBLIC_LOCAL_SERVICE === "1";
  const filtered = Boolean(query.q || query.topics.length || query.tags.length || query.starred || query.includeNotes);
  const useServerSearch = local && (filtered || query.page > 1);
  const result = useServerSearch && server ? server : fallback;
  const { items, total, page, pageCount } = result;
  const labels = Object.fromEntries([...topics, ...tags].map((t) => [t.id, t.label]));
  const activeFilters = [
    query.q ? `关键词“${query.q}”` : "",
    ...query.topics.map((id) => `主题“${labels[id] ?? id}”`),
    ...query.tags.map((id) => `标签“${labels[id] ?? id}”`),
    query.starred ? "仅星标" : "",
    query.includeNotes ? "含笔记与问答" : "",
  ].filter(Boolean).join("、");
  const href = (p: number) => `${basePath}${toSearchString({ ...query, page: p })}`;

  useEffect(() => {
    const onDeleted = () => setRefreshIndex((value) => value + 1);
    window.addEventListener(ARTICLE_DELETED_EVENT, onDeleted);
    return () => window.removeEventListener(ARTICLE_DELETED_EVENT, onDeleted);
  }, []);

  useEffect(() => {
    if (!useServerSearch) {
      setServer(null);
      return;
    }
    const controller = new AbortController();
    fetch(`/api/search/?${params.toString()}`, { signal: controller.signal })
      .then(async (r) => (r.ok ? ((await r.json()) as ServerResult) : null))
      .then(setServer)
      .catch(() => {});
    return () => controller.abort();
  }, [params.toString(), useServerSearch, refreshIndex]);

  const picks = showFeaturedWhenUnfiltered && !filtered && page === 1 ? featured(index) : [];
  const pickedSlugs = new Set(picks.map((article) => article.slug));
  const restItems = picks.length > 0 ? items.filter((article) => !pickedSlugs.has(article.slug)) : items;

  return (
    <>
      <SearchForm
        key={toSearchString({ ...query, page: 1 })}
        query={query}
        topics={topics}
        tags={tags}
        basePath={basePath}
        onNavigate={(url) => router.push(url)}
      />
      <h2 className="sr-only">文章列表</h2>
      {(filtered || index.length > 0) && (
        <p role="status" aria-live="polite" aria-atomic="true" className="status compact-status">
          共 {total} 篇{filtered ? "符合条件" : ""}文章{activeFilters ? ` · ${activeFilters}` : ""}
          {filtered ? <> · <Link href={basePath} aria-label="清除所有搜索筛选条件">清除筛选</Link></> : null}
        </p>
      )}
      {index.length === 0 ? (
        <p>暂时还没有已发布的文章。</p>
      ) : items.length === 0 ? (
        <p>没有找到符合条件的文章，请减少关键词或取消部分筛选。</p>
      ) : picks.length > 0 ? (
        <>
          <section className="library-section" aria-labelledby="featured">
            <h2 id="featured">精选</h2>
            <div className="list">
              {picks.map((a) => <ArticleCard key={a.slug} article={a} labels={labels} />)}
            </div>
          </section>
          {restItems.length > 0 && (
            <section className="library-section" aria-labelledby="all-articles">
              <h2 id="all-articles">全部文章</h2>
              <div className="list">
                {restItems.map((a) => <ArticleCard key={a.slug} article={a} labels={labels} />)}
              </div>
            </section>
          )}
        </>
      ) : (
        <div className="list" aria-busy={useServerSearch && !server}>
          {items.map((a) => <ArticleCard key={a.slug} article={a} labels={labels} />)}
        </div>
      )}
      {pageCount > 1 && (
        <nav aria-label="分页" className="pager">
          {page > 1 ? <Link href={href(page - 1)} rel="prev" aria-label={`前往第 ${page - 1} 页`}>上一页</Link> : <span aria-hidden="true" />}
          <span aria-current="page" aria-label={`当前第 ${page} 页，共 ${pageCount} 页`}>第 {page} / {pageCount} 页</span>
          {page < pageCount ? <Link href={href(page + 1)} rel="next" aria-label={`前往第 ${page + 1} 页`}>下一页</Link> : <span aria-hidden="true" />}
        </nav>
      )}
    </>
  );
}
