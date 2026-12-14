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
      <h1>{home ? "精选阅读" : "文章库"}</h1>
      <p className="page-sub">{home ? "围绕开源软件与编程 Agent 的源码拆解与架构笔记" : "全量检索 Knowledge Sea 的 AI 生成与手动文章"}</p>
      <SearchForm
        key={toSearchString({ ...query, page: 1 })}
        query={query}
        topics={topics}
        tags={tags}
        basePath={basePath}
        onNavigate={(url) => router.push(url)}
      />
      <h2 className="sr-only">文章列表</h2>
      {!notesUnavailable && (filtered || index.length > 0) && (
        <p role="status" aria-live="polite" aria-atomic="true" className="status compact-status">
          共 {total} 篇{filtered ? "符合条件" : ""}文章
          {!home && <span>排序：最近更新</span>}
        </p>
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
