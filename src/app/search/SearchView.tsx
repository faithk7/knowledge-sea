"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { ArticleCard } from "../../components/ArticleCard";
import { ARTICLE_DELETED_EVENT } from "../../components/DeleteArticleButton";
import { SearchForm } from "../../components/SearchForm";
import type { ArticleMeta } from "../../lib/meta";
import { parseQuery, searchArticles, toSearchString } from "../../lib/search";

type Term = { id: string; label: string };
type ServerResult = { items: ArticleMeta[]; total: number; page: number; pageCount: number };

export function SearchView({ index, topics, tags }: { index: ArticleMeta[]; topics: Term[]; tags: Term[] }) {
  const params = useSearchParams();
  const query = parseQuery(new URLSearchParams(params.toString()));
  const fallback = searchArticles(index, query);
  const [server, setServer] = useState<ServerResult | null>(null);
  const [refreshIndex, setRefreshIndex] = useState(0);
  const local = process.env.NEXT_PUBLIC_LOCAL_SERVICE === "1";
  const result = local && server ? server : fallback;
  const { items, total, page, pageCount } = result;
  const labels = Object.fromEntries([...topics, ...tags].map((t) => [t.id, t.label]));
  const filtered = query.q || query.topics.length || query.tags.length || query.starred || query.includeNotes;
  const activeFilters = [
    query.q ? `关键词“${query.q}”` : "",
    ...query.topics.map((id) => `主题“${labels[id] ?? id}”`),
    ...query.tags.map((id) => `标签“${labels[id] ?? id}”`),
    query.starred ? "只看星标" : "",
    query.includeNotes ? "包含笔记与问答" : "",
  ].filter(Boolean).join("、");
  const href = (p: number) => `/search/${toSearchString({ ...query, page: p })}`;

  useEffect(() => {
    const onDeleted = () => setRefreshIndex((value) => value + 1);
    window.addEventListener(ARTICLE_DELETED_EVENT, onDeleted);
    return () => window.removeEventListener(ARTICLE_DELETED_EVENT, onDeleted);
  }, []);

  useEffect(() => {
    if (!local) return;
    const controller = new AbortController();
    setServer(null);
    fetch(`/api/search/?${params.toString()}`, { signal: controller.signal })
      .then(async (r) => (r.ok ? ((await r.json()) as ServerResult) : null))
      .then(setServer)
      .catch(() => {});
    return () => controller.abort();
  }, [params.toString(), local, refreshIndex]);

  return (
    <>
      <SearchForm key={toSearchString({ ...query, page: 1 })} query={query} topics={topics} tags={tags} />
      <h2 className="sr-only">搜索结果</h2>
      <p role="status" aria-live="polite" aria-atomic="true" className="status">
        共 {total} 篇{filtered ? "符合条件" : ""}文章{activeFilters ? `，当前筛选：${activeFilters}` : ""}{local && !server ? "（正在加载本地索引…）" : ""}
        {filtered ? <> · <Link href="/search/" aria-label="清除所有搜索筛选条件">清除所有条件</Link></> : null}
      </p>
      {items.length === 0 ? <p>没有找到符合条件的文章，请减少关键词或取消部分筛选。</p> : (
        <div className="list" aria-busy={local && !server}>{items.map((a) => <ArticleCard key={a.slug} article={a} labels={labels} />)}</div>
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
