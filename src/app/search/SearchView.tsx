"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { ArticleCard } from "../../components/ArticleCard";
import { ARTICLE_DELETED_EVENT } from "../../components/DeleteArticleButton";
import { SearchForm } from "../../components/SearchForm";
import { STARS_UPDATED_EVENT } from "../../components/StarButton";
import type { ArticleMeta } from "../../lib/meta";
import { parseQuery, searchArticles, toSearchString } from "../../lib/search";

type Term = { id: string; label: string };
type ServerResult = { items: ArticleMeta[]; total: number; page: number; pageCount: number };

export function SearchView({
  index,
  topics,
  tags,
  basePath = "/",
}: {
  index: ArticleMeta[];
  topics: Term[];
  tags: Term[];
  basePath?: string;
}) {
  const router = useRouter();
  const params = useSearchParams();
  const search = params.toString();
  const query = parseQuery(new URLSearchParams(search));
  const [server, setServer] = useState<{ search: string; result: ServerResult | null }>();
  const [refreshIndex, setRefreshIndex] = useState(0);
  const local = process.env.NEXT_PUBLIC_LOCAL_SERVICE === "1";
  const filtered = Boolean(query.q || query.topics.length || query.tags.length || query.starred || query.includeNotes);
  const useServerSearch = local && (filtered || query.page > 1);
  const result = useServerSearch && server?.search === search ? server.result : undefined;
  const pending = useServerSearch && result === undefined;
  const notesUnavailable = useServerSearch && query.includeNotes && !result;
  const { items, total, page, pageCount } = result ?? searchArticles(index, query);
  const labels = Object.fromEntries([...topics, ...tags].map((t) => [t.id, t.label]));
  const home = basePath === "/";
  const href = (p: number) => `${basePath}${toSearchString({ ...query, page: p })}`;

  useEffect(() => {
    const refresh = () => setRefreshIndex((value) => value + 1);
    window.addEventListener(ARTICLE_DELETED_EVENT, refresh);
    window.addEventListener(STARS_UPDATED_EVENT, refresh);
    return () => {
      window.removeEventListener(ARTICLE_DELETED_EVENT, refresh);
      window.removeEventListener(STARS_UPDATED_EVENT, refresh);
    };
  }, []);

  useEffect(() => {
    if (!useServerSearch) {
      setServer(undefined);
      return;
    }
    const controller = new AbortController();
    fetch(`/api/search/?${search}`, { signal: controller.signal })
      .then(async (r) => (r.ok ? ((await r.json()) as ServerResult) : null))
      .catch(() => null)
      .then((result) => {
        if (!controller.signal.aborted) setServer({ search, result });
      });
    return () => controller.abort();
  }, [search, useServerSearch, refreshIndex]);

  return (
    <>
      <div className={home ? "search-panel home" : "search-panel"}>
        {home && <svg className="seascape" viewBox="0 0 520 154" fill="none" aria-hidden="true">
          <circle cx="400" cy="61" r="37" fill="#f5bb7f" />
          <path d="M0 117C215 117 230 55 330 79S440 51 526 55V154H0Z" fill="currentColor" opacity=".13" />
          <path d="M0 135C165 135 188 71 304 95S425 63 526 80V154H0Z" fill="currentColor" opacity=".25" />
          <g stroke="currentColor" strokeWidth="2.3" strokeLinecap="round">
            <path d="M201 51q7-2 12 4 3-7 11-8m12-15q5-1 8 3 3-5 8-5M451 33q6-2 10 2 2-5 8-6" />
            <path d="M312 29v77" />
          </g>
          <path d="M306 34Q299 63 264 89Q287 82 306 88Z" fill="#fffdf6" />
          <path d="M318 47Q336 63 349 90Q334 85 318 88Z" fill="#fffdf6" />
          <path d="M312 28v12l19-6Z" fill="#ee9865" />
          <path d="M259 95Q309 99 360 93L345 111H274Z" fill="var(--accent-strong)" />
          <path d="M0 135C147 134 191 87 289 105S424 81 526 97V154H0Z" fill="var(--sea)" />
          <path d="M89 138C251 82 288 137 397 115T525 112" stroke="white" strokeOpacity=".6" strokeWidth="1.5" />
          <path d="M123 154Q208 110 344 127T526 112V154Z" fill="currentColor" opacity=".36" />
        </svg>}
        <h1>{home ? "精选阅读" : "文章库"}</h1>
        <p className="page-sub">{home ? "围绕开源软件与编程 Agent 的源码拆解与架构笔记" : "按主题、标签和关键词查找文章"}</p>
      </div>
      <div className="search-dock">
        <SearchForm
          key={query.q}
          query={query}
          topics={topics}
          tags={tags}
          basePath={basePath}
          onNavigate={(url) => router.push(url)}
        />
      </div>
      {!notesUnavailable && (filtered || index.length > 0) && (
        <div className="results-heading">
          <h2>{filtered ? "搜索结果" : "最近更新"}</h2>
          <span role="status" aria-live="polite" aria-atomic="true" className="status">共 {total} 篇文章</span>
        </div>
      )}
      {notesUnavailable ? (
        pending ? <p role="status">正在检索笔记…</p> : (
          <p role="alert">无法检索笔记。<button type="button" onClick={() => {
            setServer(undefined);
            setRefreshIndex(value => value + 1);
          }}>重试</button></p>
        )
      ) : index.length === 0 ? (
        <div className="empty-state"><h2>还没有任何文章</h2>{local && <Link href="/explore/">研究第一个仓库</Link>}</div>
      ) : items.length === 0 ? (
        <div className="empty-state"><h2>没有搜索结果</h2><p>试试缩短关键词，或移除部分筛选条件。</p><Link href={basePath}>清除并重新检索</Link></div>
      ) : (
        <div className="list" aria-busy={pending}>
          {items.map((a) => <ArticleCard key={a.slug} article={a} labels={labels} basePath={basePath} query={query} />)}
        </div>
      )}
      {!notesUnavailable && pageCount > 1 && (
        <nav aria-label="分页" className="pager">
          {page > 1 ? <Link href={href(page - 1)} rel="prev" aria-label={`前往第 ${page - 1} 页`}>上一页</Link> : <span aria-hidden="true" />}
          <span aria-current="page" aria-label={`当前第 ${page} 页，共 ${pageCount} 页`}>第 {page} / {pageCount} 页</span>
          {page < pageCount ? <Link href={href(page + 1)} rel="next" aria-label={`前往第 ${page + 1} 页`}>下一页</Link> : <span aria-hidden="true" />}
        </nav>
      )}
    </>
  );
}
