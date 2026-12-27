"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import type { ArticleMeta } from "../lib/meta";
import { LIMITS } from "../lib/search";
import { BulkActions } from "./BulkActions";
import { Collections, OPEN_COLLECTIONS, type CollectionArticle } from "./Collections";

export function LibraryTools() {
  const local = process.env.NEXT_PUBLIC_LOCAL_SERVICE === "1";
  const dialog = useRef<HTMLDialogElement>(null);
  const [tool, setTool] = useState<"search" | "bulk" | { article?: CollectionArticle } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.defaultPrevented || event.isComposing || event.repeat ||
          event.metaKey || event.ctrlKey || event.altKey || document.querySelector("dialog[open]")) return;
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select, [role="textbox"]'))) return;
      event.preventDefault();
      setTool("search");
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    if (!local) return;
    const open = (event: Event) => setTool({ article: (event as CustomEvent<CollectionArticle>).detail });
    window.addEventListener(OPEN_COLLECTIONS, open);
    return () => window.removeEventListener(OPEN_COLLECTIONS, open);
  }, [local]);

  useEffect(() => {
    if (!tool) return;
    dialog.current?.showModal();
    dialog.current?.querySelector("input")?.focus();
  }, [tool]);

  const close = () => dialog.current?.close();
  return (
    <>
      <div className="library-tools" role="group" aria-label="文章库工具">
        <button className="library-tool" type="button" aria-keyshortcuts="/" aria-haspopup="dialog"
          title="快速搜索 (/)" aria-label="快速搜索" onClick={() => setTool("search")}>
          <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.75" /><path d="m13 13 4.5 4.5" /></svg>
          <span>搜索</span><kbd>/</kbd>
        </button>
        {local && <>
          <button className="library-tool" type="button" aria-haspopup="dialog" title="我的合集" aria-label="我的合集" onClick={() => setTool({})}>
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M2 5a1.5 1.5 0 0 1 1.5-1.5H8L10 6h6.5A1.5 1.5 0 0 1 18 7.5v7a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z" /></svg>
            <span>合集</span>
          </button>
          <button className="library-tool" type="button" aria-haspopup="dialog" title="批量操作" aria-label="批量操作" onClick={() => setTool("bulk")}>
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m2 5 2 2 3-4m-5 11 2 2 3-4M10 6h8m-8 9h8" /></svg>
            <span>批量操作</span>
          </button>
        </>}
      </div>
      {tool && <dialog ref={dialog} className="quick-create library-dialog" aria-labelledby="library-title"
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          if (!busy) close();
        }}
        onPointerDown={(event) => event.stopPropagation()}
        onCancel={(event) => { if (busy) event.preventDefault(); }}
        onClick={(event) => { if (!busy && event.target === event.currentTarget) close(); }}
        onClose={() => setTool(null)}>
          <div className="quick-create-content">
            <div className="quick-create-heading">
              <h2 id="library-title">{tool === "search" ? "快速搜索" : tool === "bulk" ? "批量操作" : tool.article ? "加入合集" : "我的合集"}</h2>
              <button type="button" className="secondary" disabled={busy} onClick={close}>关闭</button>
            </div>
            {tool === "search" ? <QuickSearch local={local} close={close} /> :
              tool === "bulk" ? <BulkActions busy={busy} setBusy={setBusy} close={close} /> :
              <Collections article={tool.article} busy={busy} setBusy={setBusy} close={close} />}
          </div>
      </dialog>}
    </>
  );
}

function QuickSearch({ local, close }: { local: boolean; close: () => void }) {
  const router = useRouter();
  const [text, setText] = useState("");
  const [active, setActive] = useState(-1);
  const [result, setResult] = useState<{ items: ArticleMeta[]; total: number } | null>();
  const q = text.trim();
  const search = q ? `?q=${encodeURIComponent(q)}` : "";
  const items = result?.items.slice(0, 6) ?? [];

  useEffect(() => {
    if (!local) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(`/api/search/${search}`, { signal: controller.signal });
        const data = response.ok ? await response.json() : null;
        if (!controller.signal.aborted) setResult(data);
      } catch {
        if (!controller.signal.aborted) setResult(null);
      }
    }, search ? 160 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [local, search]);

  const go = (item?: ArticleMeta) => {
    close();
    router.push(item ? `/articles/${encodeURIComponent(item.slug)}/` : `/search/${search}`);
  };

  return (
    <form className="search" onSubmit={(event) => { event.preventDefault(); go(); }}>
      <div className="row">
        <input type="search" aria-label="搜索文章" placeholder="搜索标题、正文或标签" maxLength={LIMITS.q}
          role={local ? "combobox" : undefined} aria-expanded={local ? !!items.length : undefined}
          aria-controls={local ? "quick-results" : undefined} aria-autocomplete={local ? "list" : undefined}
          aria-activedescendant={items[active] ? `quick-item-${active}` : undefined}
          value={text} onChange={(event) => {
            if (event.target.value.trim() !== q) setResult(undefined);
            setText(event.target.value);
            setActive(-1);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || !items.length) return;
            if (event.key === "Enter" && items[active]) {
              event.preventDefault();
              go(items[active]);
              return;
            }
            if (!["ArrowUp", "ArrowDown"].includes(event.key)) return;
            event.preventDefault();
            const next = event.key === "ArrowDown" ? (active + 1) % items.length : active <= 0 ? items.length - 1 : active - 1;
            setActive(next);
            document.getElementById(`quick-item-${next}`)?.scrollIntoView({ block: "nearest" });
          }} />
        <button type="submit">搜索</button>
      </div>
      {local && <>
        <div className="library-line hint">
          <span role="status">{result === undefined ? "搜索中…" : !result ? "预览不可用" : !result.total ? "没有匹配的文章" :
            q ? `共 ${result.total} 篇` : "最近更新"}</span>
          <span>↑ ↓ 选择 · 回车打开 · Esc 关闭</span>
        </div>
        <div id="quick-results" role="listbox" aria-label="搜索结果" className="library-list">
          {items.map((item, i) => (
            <div key={item.slug} id={`quick-item-${i}`} role="option" aria-selected={active === i}
              onClick={() => go(item)}>
              <span>{item.title}</span>
              <small>{item.summary}</small>
            </div>
          ))}
        </div>
      </>}
    </form>
  );
}
