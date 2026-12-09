"use client";

import { useEffect, useRef, useState } from "react";
import { toSearchString, type Query } from "../lib/search";

type Term = { id: string; label: string };

const COMPACT_TAG_LIMIT = 10;

export function SearchForm({
  query,
  topics,
  tags,
  basePath = "/",
  onNavigate,
}: {
  query?: Query;
  topics?: Term[];
  tags?: Term[];
  basePath?: string;
  onNavigate?: (url: string) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const [showAllTags, setShowAllTags] = useState(false);

  const current: Query = query ?? { q: "", topics: [], tags: [], starred: false, includeNotes: false, page: 1 };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest("input, textarea, select"))) return;
      event.preventDefault();
      inputRef.current?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  const navigateWith = (next: Query) => {
    const url = `${basePath}${toSearchString({ ...next, page: 1 })}`;
    if (onNavigate) onNavigate(url);
    else if (typeof window !== "undefined") window.location.assign(url);
  };

  const toggleTerm = (field: "topics" | "tags", id: string) => {
    const list = current[field];
    const nextList = list.includes(id) ? list.filter((item) => item !== id) : [...list, id];
    navigateWith({ ...current, q: inputRef.current?.value ?? current.q, [field]: nextList });
  };

  const toggleFlag = (field: "starred" | "includeNotes") => {
    navigateWith({ ...current, q: inputRef.current?.value ?? current.q, [field]: !current[field] });
  };

  const local = process.env.NEXT_PUBLIC_LOCAL_SERVICE === "1";
  const allTopics = topics ?? [];
  const allTags = tags ?? [];
  const visibleTags = showAllTags || allTags.length <= COMPACT_TAG_LIMIT
    ? allTags
    : allTags.filter((term, index) => index < COMPACT_TAG_LIMIT || current.tags.includes(term.id));
  const hiddenTagCount = Math.max(0, allTags.length - visibleTags.length);
  const hasFilterHint = Boolean(allTopics.length || allTags.length);
  const hasFilters = Boolean(allTopics.length || allTags.length || local);

  return (
    <form
      ref={formRef}
      action={basePath}
      method="get"
      role="search"
      className="search search-compact"
      onSubmit={(event) => {
        if (!onNavigate) return;
        event.preventDefault();
        navigateWith({ ...current, q: inputRef.current?.value ?? "" });
      }}
    >
      <label htmlFor="q">搜索文章与笔记</label>
      <div className="row">
        <input
          id="q"
          ref={inputRef}
          name="q"
          type="search"
          maxLength={80}
          defaultValue={current.q}
          placeholder="搜索标题、正文、笔记关键词（按 / 聚焦）"
          aria-keyshortcuts="/"
          aria-describedby={hasFilterHint ? "search-filter-hint" : undefined}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            if (event.currentTarget.value) {
              event.currentTarget.value = "";
              if (current.q) navigateWith({ ...current, q: "" });
            } else {
              event.currentTarget.blur();
            }
          }}
        />
        <button type="submit">搜索</button>
      </div>

      {hasFilters && (
        <div className="filter-bar" aria-label="筛选条件">
          {local && (
            <div className="filter-group">
              <span className="filter-label">范围</span>
              <div className="filter-pills">
                <label className={`filter-pill flag${current.starred ? " active" : ""}`}>
                  <input
                    className="sr-only"
                    type="checkbox"
                    name="starred"
                    value="1"
                    checked={current.starred}
                    onChange={() => toggleFlag("starred")}
                  />
                  <span aria-hidden="true">★</span>
                  <span>仅星标</span>
                </label>
                <label className={`filter-pill flag${current.includeNotes ? " active" : ""}`}>
                  <input
                    className="sr-only"
                    type="checkbox"
                    name="notes"
                    value="1"
                    checked={current.includeNotes}
                    onChange={() => toggleFlag("includeNotes")}
                  />
                  <span>含笔记与问答</span>
                </label>
              </div>
            </div>
          )}

          {allTopics.length > 0 && (
            <div className="filter-group" role="group" aria-labelledby="filter-topics-label">
              <span id="filter-topics-label" className="filter-label">主题</span>
              <div className="filter-pills">
                {allTopics.map((t) => {
                  const active = current.topics.includes(t.id);
                  return (
                    <label key={t.id} className={`filter-pill topic${active ? " active" : ""}`}>
                      <input
                        className="sr-only"
                        type="checkbox"
                        name="topic"
                        value={t.id}
                        checked={active}
                        onChange={() => toggleTerm("topics", t.id)}
                      />
                      <span>{t.label}</span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          {allTags.length > 0 && (
            <div className="filter-group" role="group" aria-labelledby="filter-tags-label">
              <span id="filter-tags-label" className="filter-label">标签</span>
              <div className="filter-pills">
                {visibleTags.map((t) => {
                  const active = current.tags.includes(t.id);
                  return (
                    <label key={t.id} className={`filter-pill tag${active ? " active" : ""}`}>
                      <input
                        className="sr-only"
                        type="checkbox"
                        name="tag"
                        value={t.id}
                        checked={active}
                        onChange={() => toggleTerm("tags", t.id)}
                      />
                      <span>{t.label}</span>
                    </label>
                  );
                })}
                {hiddenTagCount > 0 && (
                  <button
                    type="button"
                    className="filter-pill more-toggle"
                    onClick={() => setShowAllTags(true)}
                  >
                    +{hiddenTagCount} 更多
                  </button>
                )}
                {showAllTags && allTags.length > COMPACT_TAG_LIMIT && (
                  <button
                    type="button"
                    className="filter-pill more-toggle"
                    onClick={() => setShowAllTags(false)}
                  >
                    收起
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}
      {hasFilterHint && (
        <p id="search-filter-hint" className="sr-only">关键词、主题、标签和本地筛选同时选择时，文章须全部满足（AND）。</p>
      )}
    </form>
  );
}
