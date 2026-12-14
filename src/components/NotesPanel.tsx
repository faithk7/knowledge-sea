"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { Note } from "../lib/store/types";
import { sortNotes, type NoteAnchor, type NoteSortMode } from "./article-anchors";

type Filter = "all" | "anchored" | "detached" | "unresolved";
const SORT_KEY = "ks:notes:sort";
const sortLabels: Array<[NoteSortMode, string]> = [
  ["reading", "阅读顺序"],
  ["newest", "最新创建"],
  ["oldest", "最早创建"],
  ["updated", "最近更新"],
];
const filterLabels: Array<[Filter, string]> = [
  ["all", "全部"],
  ["anchored", "当前版本"],
  ["detached", "历史片段"],
  ["unresolved", "未解决"],
];

export function NotesPanel({
  notes,
  anchors,
  composer,
  children,
}: {
  composer: ReactNode;
  notes: Note[];
  anchors: Record<string, NoteAnchor>;
  children: (visibleNotes: Note[]) => ReactNode;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const [sortMode, setSortMode] = useState<NoteSortMode>("reading");

  useEffect(() => {
    const stored = window.localStorage.getItem(SORT_KEY);
    if (stored && sortLabels.some(([mode]) => mode === stored)) setSortMode(stored as NoteSortMode);
  }, []);

  const visibleNotes = useMemo(() => {
    const anchorMap = new Map(Object.entries(anchors));
    const filtered = notes.filter((note) => {
      if (filter === "unresolved") return note.status !== "resolved";
      if (filter === "all") return true;
      return anchors[note.id]?.state === filter;
    });
    return sortNotes(filtered, anchorMap, sortMode);
  }, [anchors, filter, notes, sortMode]);

  return (
    <>
      <div className="notes-rail">
        {composer}
        <div className="notes-toolbar">
          <div className="note-filter-pills" role="group" aria-label="筛选笔记">
            {filterLabels.map(([value, label]) => (
              <button key={value} type="button" className={filter === value ? "active" : ""} aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}</button>
            ))}
          </div>
          <label className="note-sort-label">
            排序
            <select value={sortMode} onChange={(event) => {
              const mode = event.target.value as NoteSortMode;
              setSortMode(mode);
              window.localStorage.setItem(SORT_KEY, mode);
            }}>
              {sortLabels.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
        </div>
      </div>
      <section className="note-list" aria-label="全部笔记">{children(visibleNotes)}</section>
    </>
  );
}
