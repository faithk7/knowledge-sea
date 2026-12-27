"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { apiFetch } from "../desktop/api";
import type { ArticleMeta } from "../lib/meta";

type Collection = { name: string; slugs: string[] };
export type CollectionArticle = Pick<ArticleMeta, "slug" | "title">;
export const OPEN_COLLECTIONS = "knowledge-sea:open-collections";

export function Collections({ article, busy, setBusy, close }: {
  article?: CollectionArticle;
  busy: boolean;
  setBusy: (value: boolean) => void;
  close: () => void;
}) {
  const [collections, setCollections] = useState<Collection[]>();
  const [name, setName] = useState("");
  const [selected, setSelected] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const current = collections?.find(c => c.name === selected);

  useEffect(() => {
    const controller = new AbortController();
    apiFetch<{ collections: Collection[] }>("/api/collections/", controller.signal)
      .then(data => setCollections(data.collections))
      .catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, []);

  const save = async (name: string, slug?: string, included?: boolean) => {
    if (busy || !collections || !name) return;
    setBusy(true);
    setMessage("");
    setError("");
    try {
      const response = await fetch("/api/collections/", {
        method: included === undefined ? "POST" : "PUT",
        headers: { "content-type": "application/json", "x-knowledge-sea-mutation": "1" },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({ name, slug, included }),
      });
      if (!response.ok) throw new Error((await response.json()).error ?? "保存合集失败");
      if (included === undefined) {
        setCollections([{ name, slugs: slug ? [slug] : [] }, ...collections]);
        setName("");
        if (!article) setSelected(name);
        setMessage(slug ? `已创建「${name}」并加入文章` : `已创建「${name}」`);
      } else if (slug) {
        setCollections(collections.map(c => c.name !== name ? c : {
          name, slugs: included ? [...c.slugs, slug] : c.slugs.filter(s => s !== slug),
        }));
        setMessage(included ? `已加入「${name}」` : `已从「${name}」移除`);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "保存合集失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="search collection-panel">
      {current ? (
        <CollectionContents collection={current} busy={busy} close={close}
          back={() => { setSelected(""); setError(""); setMessage(""); }}
          toggle={(slug, included) => void save(current.name, slug, included)} />
      ) : <>
        {article && <p>{article.title}</p>}
        <form className="row" onSubmit={event => { event.preventDefault(); void save(name.trim(), article?.slug); }}>
          <input type="text" aria-label="合集名称" placeholder="输入新合集名称" maxLength={80} required
            value={name} disabled={busy} onChange={event => setName(event.target.value)} />
          <button type="submit" disabled={!collections || busy || !name.trim()}>{article ? "新建并加入" : "新建合集"}</button>
        </form>
        {!collections && !error && <p role="status">加载中…</p>}
        {collections?.length === 0 && <p className="hint">还没有合集。创建一个合集，把想一起阅读的文章放在这里。</p>}
        <div className="library-list">
          {collections?.map(c => article ? (
            <label key={c.name} className="check">
              <input type="checkbox" checked={c.slugs.includes(article.slug)} disabled={busy}
                onChange={event => void save(c.name, article.slug, event.target.checked)} />
              {c.name}（{c.slugs.length} 篇）
            </label>
          ) : (
            <button key={c.name} type="button" className="library-line secondary" disabled={busy}
              onClick={() => { setSelected(c.name); setError(""); }}>
              {c.name}<span className="hint">{c.slugs.length} 篇 ›</span>
            </button>
          ))}
        </div>
      </>}
      {message && <p role="status" className="hint">{message}</p>}
      {error && <p role="alert" className="error">{error}</p>}
    </div>
  );
}

function CollectionContents({ collection, busy, close, back, toggle }: {
  collection: Collection;
  busy: boolean;
  close: () => void;
  back: () => void;
  toggle: (slug: string, included: boolean) => void;
}) {
  const [articles, setArticles] = useState<CollectionArticle[]>();
  const [filter, setFilter] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    apiFetch<{ articles: CollectionArticle[] }>("/api/articles/", controller.signal)
      .then(data => setArticles(data.articles))
      .catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, []);
  const members = new Set(collection.slugs);
  const q = filter.trim().toLowerCase();
  const visible = articles?.filter(a => q ? `${a.title} ${a.slug}`.toLowerCase().includes(q) : members.has(a.slug));
  return <>
    <div className="library-line">
      <h3>{collection.name} · {members.size} 篇</h3>
      <button type="button" className="linklike" disabled={busy} onClick={back}>全部合集</button>
    </div>
    <div className="row">
      <input autoFocus type="search" aria-label="搜索文章加入合集" placeholder="搜索文章库，添加文章" value={filter}
        onChange={event => setFilter(event.target.value)} />
    </div>
    {error ? <p role="alert" className="error">{error}</p> : !visible ? <p role="status">加载中…</p> :
      visible.length === 0 && <p className="hint">{q ? "没有匹配的文章" : "合集中还没有文章"}</p>}
    <div className="library-list">
      {visible?.map(({ slug, title }) => (
        <div key={slug} className="library-line">
          <Link href={`/articles/${encodeURIComponent(slug)}/`} onClick={close}>{title}</Link>
          <button type="button" className="linklike" disabled={busy} onClick={() => toggle(slug, !members.has(slug))}
            aria-label={`${members.has(slug) ? "移出合集" : "加入合集"}：${title}`}>{members.has(slug) ? "移出" : "加入"}</button>
        </div>
      ))}
    </div>
  </>;
}
