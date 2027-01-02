"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { LIMITS, toSearchString, type Query } from "../lib/search";

type Term = { id: string; label: string };

export function SearchForm({ query, topics = [], tags = [], basePath = "/", onNavigate }: {
  query?: Query;
  topics?: Term[];
  tags?: Term[];
  basePath?: string;
  onNavigate?: (url: string) => void;
}) {
  const current = query ?? { q: "", topics: [], tags: [], starred: false, includeNotes: false, page: 1 };
  const home = basePath === "/";
  const local = process.env.NEXT_PUBLIC_LOCAL_SERVICE === "1";
  const input = useRef<HTMLInputElement>(null);
  const tagToggle = useRef<HTMLButtonElement>(null);
  const hasDrawer = tags.length > 0 || (home && topics.length > 0);
  const drawerCount = home ? current.topics.length + current.tags.length : current.tags.length;
  const [expanded, setExpanded] = useState(current.tags.length > 0);
  useEffect(() => {
    if (current.tags.length) setExpanded(true);
  }, [current.tags.length]);
  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey
      ) return;
      if (document.querySelector("dialog[open]")) return;
      event.preventDefault();
      setExpanded(false);
      tagToggle.current?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [expanded]);
  const navigate = (changes: Partial<Query>) => {
    const url = basePath + toSearchString({ ...current, q: input.current?.value ?? current.q, ...changes, page: 1 });
    if (onNavigate) onNavigate(url);
    else window.location.assign(url);
  };
  const toggle = (field: "topics" | "tags", id: string) => {
    const selected = current[field];
    navigate({ [field]: selected.includes(id) ? selected.filter((v) => v !== id) : [...selected, id] });
  };
  const termGroup = (field: "topics" | "tags", label: string, terms: Term[]) => terms.length > 0 && (
    <div className="filter-group" role="group" aria-label={label}>
      <span className="filter-label">{label}</span>
      <div className="filter-pills">
        {terms.map(({ id, label }) => {
          const checked = current[field].includes(id);
          return (
            <label key={id} className="filter-pill">
              <input className="sr-only" type="checkbox" name={field === "topics" ? "topic" : "tag"} value={id}
                checked={checked} disabled={!checked && current[field].length >= LIMITS.terms} onChange={() => toggle(field, id)} />
              {label}
            </label>
          );
        })}
      </div>
    </div>
  );
  const flags = local && (
    <div className="filter-pills" role="group" aria-label="搜索范围">
      <label className="filter-pill flag">
        <input className="sr-only" type="checkbox" name="starred" value="1" checked={current.starred} onChange={() => navigate({ starred: !current.starred })} />
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m10 2 2.45 5.1 5.55.8-4 3.95.95 5.6L10 14.8l-4.95 2.65.95-5.6-4-3.95 5.55-.8Z" /></svg>仅星标
      </label>
      <label className="filter-pill flag">
        <input className="sr-only" type="checkbox" name="notes" value="1" checked={current.includeNotes} onChange={() => navigate({ includeNotes: !current.includeNotes })} />
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 3h10q2 0 2 2v7l-5 5H5q-2 0-2-2V5q0-2 2-2Zm7 14v-5h5M7 7h6m-6 3h2" /></svg>
        {home ? "含笔记" : "含笔记与问答"}
      </label>
    </div>
  );
  const active = [
    ...(current.q ? [{ label: current.q, remove: () => navigate({ q: "" }) }] : []),
    ...current.topics.map(id => ({ label: "主题 · " + (topics.find(t => t.id === id)?.label ?? id), remove: () => toggle("topics", id) })),
    ...current.tags.map(id => ({ label: "标签 · " + (tags.find(t => t.id === id)?.label ?? id), remove: () => toggle("tags", id) })),
    ...(current.starred ? [{ label: "仅星标", remove: () => navigate({ starred: false }) }] : []),
    ...(current.includeNotes ? [{ label: "含笔记与问答", remove: () => navigate({ includeNotes: false }) }] : []),
  ];

  return (
    <form action={basePath} method="get" role="search" className="search search-compact" onSubmit={(event) => {
      event.preventDefault();
      navigate({});
    }}>
      <div className="sr-only"><label htmlFor="q">{local ? "搜索文章与笔记" : "搜索文章"}</label></div>
      <div className="search-shell">
        <div className="search-field">
          <button type="submit" className="search-submit" aria-label="搜索">
            <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.75" /><path d="m13 13 4.5 4.5" /></svg>
          </button>
          <input id="q" ref={input} name="q" type="search" maxLength={LIMITS.q} defaultValue={current.q}
            placeholder={current.includeNotes ? "搜索文章、笔记与问答" : "搜索标题、正文或标签"}
            aria-describedby="search-filter-hint"
            onKeyDown={(event) => {
              if (
                event.key !== "Escape" ||
                event.nativeEvent.isComposing ||
                event.nativeEvent.keyCode === 229 ||
                event.metaKey ||
                event.ctrlKey ||
                event.altKey ||
                event.shiftKey
              ) return;
              event.preventDefault();
              if (!event.currentTarget.value) event.currentTarget.blur();
              event.currentTarget.value = "";
              if (current.q) navigate({ q: "" });
            }} />
          <button type="button" className="clear-search" aria-label="清空关键词" onClick={() => {
            if (input.current) input.current.value = "";
            if (current.q) navigate({ q: "" });
            else input.current?.focus();
          }}>×</button>
        </div>
        {flags}
        {hasDrawer && (
          <button ref={tagToggle} type="button" className="secondary tag-toggle" aria-controls="tag-drawer" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M2 6h3m4 0h9M2 14h9m4 0h3" /><circle cx="7" cy="6" r="2" /><circle cx="13" cy="14" r="2" /></svg>
            标签筛选 {drawerCount || ""}
            <svg className="chevron" viewBox="0 0 20 20" aria-hidden="true"><path d="m5 8 5 5 5-5" /></svg>
          </button>
        )}
      </div>
      {!home && termGroup("topics", "主题", topics)}
      {hasDrawer && (
        <div className="filter-bar" id="tag-drawer" hidden={!expanded}>
          {home && termGroup("topics", "主题", topics)}
          {termGroup("tags", "标签", tags)}
        </div>
      )}
      {active.length > 0 && <div className="active-filters" aria-label="已选条件">
        {active.map(({ label, remove }, i) => <button type="button" key={i} aria-label={`移除${label}`} onClick={remove}>{label} ×</button>)}
        <Link href={basePath} aria-label="清除所有搜索筛选条件">清除筛选</Link>
      </div>}
      <p id="search-filter-hint" className="sr-only">文章须同时符合关键词和选中的筛选条件。主题和标签各可选 {LIMITS.terms} 个。</p>
    </form>
  );
}
