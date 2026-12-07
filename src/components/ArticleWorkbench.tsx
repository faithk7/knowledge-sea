"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Note, NoteReply } from "../lib/store/types";
import { renderArticleDiagrams } from "./article-diagrams";


function textWithoutControls(element: Element): string {
  const clone = element.cloneNode(true) as Element;
  clone.querySelectorAll("button").forEach((button) => button.remove());
  return (clone.textContent ?? "").replace(/\s+/g, " ").trim();
}

function noteExcerpt(note: Note): string {
  return note.body.replace(/\s+/g, " ").trim().slice(0, 40) || note.id;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

type SelectionState = {
  blockId?: string;
  quoteExact?: string;
  quotePrefix?: string;
  quoteSuffix?: string;
  text?: string;
};

export function ArticleWorkbench({ slug, html }: { slug: string; html: string }) {
  const local = process.env.NEXT_PUBLIC_LOCAL_SERVICE === "1";
  const proseRef = useRef<HTMLDivElement>(null);
  const drawerRef = useRef<HTMLElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const openTriggerRef = useRef<HTMLElement | null>(null);
  const restoreFocusRef = useRef(false);
  const [open, setOpen] = useState(false);
  const [focusTarget, setFocusTarget] = useState<"composer" | "panel" | null>(null);
  const [notes, setNotes] = useState<Note[]>([]);
  const [replies, setReplies] = useState<NoteReply[]>([]);
  const [locatedIds, setLocatedIds] = useState<Set<string>>(() => new Set());
  const [selection, setSelection] = useState<SelectionState | null>(null);
  const [body, setBody] = useState("");
  const [kind, setKind] = useState<"note" | "question">("note");
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [pendingNoteId, setPendingNoteId] = useState<string | null>(null);

  useEffect(() => {
    if (proseRef.current) return renderArticleDiagrams(proseRef.current);
  }, [html]);

  const load = useCallback(async () => {
    const response = await fetch(`/api/articles/${encodeURIComponent(slug)}/notes/`);
    if (response.ok) {
      const data = (await response.json()) as { notes: Note[]; replies: NoteReply[] };
      setNotes(data.notes);
      setReplies(data.replies);
    }
  }, [slug]);

  useEffect(() => {
    if (!local) return;
    void load();
  }, [load, local]);

  const hasQueuedNotes = notes.some((n) => n.status === "queued");
  useEffect(() => {
    if (!local || !hasQueuedNotes) return;
    const timer = setInterval(() => void load(), 5000);
    return () => clearInterval(timer);
  }, [load, local, hasQueuedNotes]);

  const openDrawer = (trigger: HTMLElement | null, target: "composer" | "panel") => {
    openTriggerRef.current = trigger ?? toggleRef.current;
    setOpen(true);
    setFocusTarget(target);
  };

  const closeDrawer = (restoreFocus = true) => {
    restoreFocusRef.current = restoreFocus;
    setFocusTarget(null);
    setOpen(false);
  };

  useEffect(() => {
    if (!open || !focusTarget) return;
    const frame = requestAnimationFrame(() => {
      (focusTarget === "composer" ? composerRef.current : drawerRef.current)?.focus();
      setFocusTarget(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [focusTarget, open]);

  useEffect(() => {
    if (open || !restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    const trigger = openTriggerRef.current;
    const frame = requestAnimationFrame(() => {
      (trigger?.isConnected ? trigger : toggleRef.current)?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  useEffect(() => {
    if (!local || !open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      const target = event.target;
      if (selection && target instanceof Node && drawerRef.current?.contains(target)) {
        setSelection(null);
        setStatus("已清除选区");
        return;
      }
      closeDrawer();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [local, open, selection]);

  useEffect(() => {
    if (!local) return;
    const onMouseUp = () => {
      const root = proseRef.current;
      const sel = window.getSelection();
      if (!root || !sel || sel.isCollapsed || !root.contains(sel.anchorNode)) return;
      const text = sel.toString().replace(/\s+/g, " ").trim();
      if (!text) return;
      const element = sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement;
      const block = element?.closest("[data-block-id]");
      const blockText = block ? textWithoutControls(block) : "";
      const exact = text.slice(0, 500);
      const index = exact ? blockText.indexOf(exact) : -1;
      setSelection({
        blockId: block?.getAttribute("data-block-id") ?? undefined,
        quoteExact: exact,
        quotePrefix: index >= 0 ? blockText.slice(Math.max(0, index - 32), index) : undefined,
        quoteSuffix: index >= 0 ? blockText.slice(index + exact.length, index + exact.length + 32) : undefined,
        text,
      });
      openDrawer(null, "composer");
    };
    document.addEventListener("mouseup", onMouseUp);
    return () => document.removeEventListener("mouseup", onMouseUp);
  }, [local]);

  const submitNote = async () => {
    if (!body.trim()) return;
    setBusy(true); setError(""); setStatus("");
    try {
      const response = await fetch(`/api/articles/${encodeURIComponent(slug)}/notes/`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-knowledge-sea-mutation": "1" },
        body: JSON.stringify({ kind, body, ...(selection ?? {}) }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? "保存失败");
      setBody(""); setSelection(null);
      if (kind === "question") await ask(data.note.id);
      else await load();
      setStatus(kind === "question" ? "已保存问题，正在生成回答" : "已保存笔记");
    } catch (e) { setError(errorMessage(e, "保存失败")); }
    finally { setBusy(false); }
  };

  const ask = async (noteId: string) => {
    const response = await fetch(`/api/notes/${encodeURIComponent(noteId)}/ask/`, { method: "POST", headers: { "x-knowledge-sea-mutation": "1" } });
    if (!response.ok) throw new Error((await response.json()).error ?? "提问失败");
    await load();
  };

  const followUp = async (note: Note, input: HTMLTextAreaElement) => {
    const value = input.value.trim();
    if (!value || pendingNoteId === note.id) return;
    setPendingNoteId(note.id); setError(""); setStatus("");
    try {
      const response = await fetch(`/api/notes/${encodeURIComponent(note.id)}/replies/`, {
        method: "POST", headers: { "content-type": "application/json", "x-knowledge-sea-mutation": "1" }, body: JSON.stringify({ body: value }),
      });
      if (!response.ok) throw new Error((await response.json()).error ?? "追问失败");
      input.value = "";
      await ask(note.id);
      setStatus("已发送追问，正在重新生成回答");
    } catch (e) { setError(errorMessage(e, "追问失败")); }
    finally { setPendingNoteId((current) => current === note.id ? null : current); }
  };

  const regenerate = async (note: Note) => {
    if (pendingNoteId === note.id) return;
    setPendingNoteId(note.id); setError(""); setStatus("");
    try {
      await ask(note.id);
      setStatus("已加入重新生成队列");
    } catch (e) { setError(errorMessage(e, "重新生成失败")); }
    finally { setPendingNoteId((current) => current === note.id ? null : current); }
  };

  const locateBlock = (note: Note): Element | null => {
    const root = proseRef.current;
    if (!root) return null;
    if (note.blockId) {
      const byId = root.querySelector(`[data-block-id="${CSS.escape(note.blockId)}"]`);
      if (byId) return byId;
    }
    if (note.quoteExact) {
      const candidates = [...root.querySelectorAll("[data-block-id]")].filter((block) => textWithoutControls(block).includes(note.quoteExact!));
      if (candidates.length > 0) {
        return candidates.find((block) => {
          const text = textWithoutControls(block);
          const index = text.indexOf(note.quoteExact!);
          return (!note.quotePrefix || text.slice(Math.max(0, index - 32), index).endsWith(note.quotePrefix.slice(-32))) &&
            (!note.quoteSuffix || text.slice(index + note.quoteExact!.length, index + note.quoteExact!.length + 32).startsWith(note.quoteSuffix.slice(0, 32)));
        }) ?? candidates[0] ?? null;
      }
    }
    return null;
  };

  useEffect(() => {
    const root = proseRef.current;
    if (!root || !local) return;
    root.querySelectorAll(".block-anchor-action").forEach((x) => x.remove());
    for (const block of root.querySelectorAll("[data-block-id]")) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "block-anchor-action";
      button.textContent = "+";
      button.title = "为此段落添加笔记或提问";
      button.setAttribute("aria-label", "为此段落添加笔记或提问");
      button.onclick = () => {
        const text = textWithoutControls(block);
        setSelection({
          blockId: block.getAttribute("data-block-id") ?? undefined,
          quoteExact: text.slice(0, 120),
          text: text.slice(0, 240),
        });
        openDrawer(button, "composer");
      };
      block.appendChild(button);
    }
    return () => { root.querySelectorAll(".block-anchor-action").forEach((x) => x.remove()); };
  }, [html, local]);

  useEffect(() => {
    const root = proseRef.current;
    if (!root || !local) return;
    root.querySelectorAll(".note-marker").forEach((x) => x.remove());
    const found = new Set<string>();
    for (const note of notes) {
      const block = locateBlock(note);
      if (!block) continue;
      found.add(note.id);
      const marker = document.createElement("button");
      marker.type = "button";
      marker.className = "note-marker";
      marker.textContent = note.kind === "question" ? "?" : "笔";
      marker.title = note.body.slice(0, 120);
      marker.setAttribute("aria-label", `打开${note.kind === "question" ? "问题" : "笔记"}：${noteExcerpt(note)}`);
      marker.onclick = () => openDrawer(marker, "panel");
      block.appendChild(marker);
    }
    setLocatedIds(found);
    return () => { root.querySelectorAll(".note-marker").forEach((x) => x.remove()); };
  }, [notes, html, local]);

  const mutateNote = async (note: Note, patch: { body?: string; status?: Note["status"] }) => {
    setError(""); setStatus("");
    try {
      const response = await fetch(`/api/notes/${encodeURIComponent(note.id)}/`, {
        method: "PATCH", headers: { "content-type": "application/json", "x-knowledge-sea-mutation": "1" }, body: JSON.stringify(patch),
      });
      if (!response.ok) throw new Error((await response.json()).error ?? "更新失败");
      await load();
      setStatus(patch.status === "resolved" ? "已标记为解决" : "笔记已更新");
    } catch (e) { setError(errorMessage(e, "更新失败")); }
  };
  const editNote = async (note: Note) => {
    const next = window.prompt("编辑笔记 / 问题", note.body);
    if (next?.trim()) await mutateNote(note, { body: next.trim() });
  };
  const removeNote = async (note: Note) => {
    if (!window.confirm("删除这条笔记或整个问答线程？")) return;
    setError(""); setStatus("");
    try {
      const response = await fetch(`/api/notes/${encodeURIComponent(note.id)}/`, { method: "DELETE", headers: { "x-knowledge-sea-mutation": "1" } });
      if (!response.ok && response.status !== 204) throw new Error((await response.json()).error ?? "删除失败");
      await load();
      setStatus("已删除笔记或问答线程");
    } catch (e) { setError(errorMessage(e, "删除失败")); }
  };
  const promote = async (note: Note) => {
    setError(""); setStatus("");
    try {
      const response = await fetch(`/api/notes/${encodeURIComponent(note.id)}/promote/`, { method: "POST", headers: { "x-knowledge-sea-mutation": "1" } });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? "升格失败");
      setStatus("已加入主题生成队列");
    } catch (e) { setError(errorMessage(e, "升格失败")); }
  };

  const noteReplies = (id: string) => replies.filter((r) => r.noteId === id);
  const scrollToNote = (note: Note) => {
    const block = locateBlock(note);
    if (!(block instanceof HTMLElement)) {
      setStatus("未找到锚定段落");
      return;
    }
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    block.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "center" });
    block.setAttribute("tabindex", "-1");
    block.focus({ preventScroll: true });
    setStatus("已定位到锚定段落");
  };

  if (!local) return <div className="prose" ref={proseRef} dangerouslySetInnerHTML={{ __html: html }} />;

  return (
    <div className="workbench">
      <div className="prose" ref={proseRef} dangerouslySetInnerHTML={{ __html: html }} />
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">{status}</p>
      <button type="button" className="drawer-toggle" ref={toggleRef} onClick={() => open ? closeDrawer(false) : openDrawer(toggleRef.current, "composer")} aria-expanded={open} aria-controls="note-drawer">
        {open ? "收起笔记" : `笔记 / 问答（${notes.length}）`}
      </button>
      {open && (
        <aside className="note-drawer" id="note-drawer" ref={drawerRef} tabIndex={-1} aria-labelledby="note-drawer-title">
          <header className="note-drawer-header">
            <h2 id="note-drawer-title">文章笔记与问答</h2>
            <button type="button" className="linklike" onClick={() => closeDrawer()}>关闭面板</button>
          </header>
          <section>
            <h3>新建{selection?.text ? "锚定笔记" : "笔记"}</h3>
            {selection?.text && <blockquote>{selection.text.slice(0, 240)}</blockquote>}
            <fieldset>
              <legend>类型</legend>
              <label className="check"><input type="radio" name="note-kind" checked={kind === "note"} onChange={() => setKind("note")} />笔记</label>
              <label className="check"><input type="radio" name="note-kind" checked={kind === "question"} onChange={() => setKind("question")} />问题</label>
            </fieldset>
            <label htmlFor="new-note-body">笔记或问题内容</label>
            <textarea
              id="new-note-body"
              ref={composerRef}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  void submitNote();
                }
              }}
              rows={4}
              placeholder="记录想法，或向文章与关联仓库提问…"
              aria-describedby="note-composer-hint"
            />
            <small id="note-composer-hint" className="hint">按 Ctrl/Cmd + Enter {kind === "question" ? "保存并提问" : "保存笔记"}</small>
            <div className="actions">
              <button type="button" disabled={busy || !body.trim()} aria-busy={busy} onClick={() => void submitNote()}>{busy ? "保存中…" : kind === "question" ? "保存并提问" : "保存笔记"}</button>
              {selection && <button type="button" className="secondary" onClick={() => { setSelection(null); setStatus("已清除选区"); }}>清除选区</button>}
            </div>
            {error && <p className="error" role="alert">{error}</p>}
          </section>
          <section>
            <h3>全部笔记</h3>
            {notes.length === 0 ? <p className="hint">还没有笔记。选中正文文字即可创建锚定笔记或提问。</p> : notes.map((note) => (
              <article key={note.id} className={`note ${note.kind}`}>
                <header>
                  <strong>{note.kind === "question" ? "问题" : "笔记"}</strong>
                  <span className="status-badge">{note.status}</span>
                  {locatedIds.has(note.id) && <button type="button" className="linklike" aria-label={`定位到笔记：${noteExcerpt(note)}`} onClick={() => scrollToNote(note)}>定位</button>}
                  {!locatedIds.has(note.id) && <span className="status-badge">未定位</span>}
                </header>
                <p>{note.body}</p>
                {note.quoteExact && <blockquote>{note.quoteExact}</blockquote>}
                {noteReplies(note.id).map((reply) => (
                  <div key={reply.id} className={`reply ${reply.author}`}>
                    <strong>{reply.author === "user" ? "你" : "AI"}</strong>
                    <p>{reply.body}</p>
                    {reply.sourcesJson && (() => {
                      try {
                        const sources = JSON.parse(reply.sourcesJson) as Array<{ label?: string; url?: string }>;
                        return sources.length > 0 ? <ul className="sources">{sources.map((src, i) => { const safe = src.url && /^https:\/\//i.test(src.url) ? src.url : undefined; return <li key={i}>{safe ? <a href={safe}>{src.label ?? safe}</a> : src.label ?? src.url}</li>; })}</ul> : null;
                      } catch { return null; }
                    })()}
                  </div>
                ))}
                <div className="actions note-actions">
                  <button type="button" className="linklike" aria-label={`编辑笔记：${noteExcerpt(note)}`} onClick={() => void editNote(note)}>编辑</button>
                  {note.status !== "resolved" && <button type="button" className="linklike" aria-label={`标记已解决：${noteExcerpt(note)}`} onClick={() => void mutateNote(note, { status: "resolved" })}>标记已解决</button>}
                  {note.kind === "question" && <button type="button" className="linklike" aria-label={`升格为主题：${noteExcerpt(note)}`} onClick={() => void promote(note)}>升格为主题</button>}
                  <button type="button" className="linklike danger" aria-label={`删除笔记：${noteExcerpt(note)}`} onClick={() => void removeNote(note)}>删除</button>
                </div>
                {note.kind === "question" && (
                  <div className="followup">
                    <textarea rows={2} placeholder="追问或补充约束…" aria-label={`追问：${noteExcerpt(note)}`} aria-describedby={`followup-hint-${note.id}`} onKeyDown={(e) => {
                      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                        e.preventDefault();
                        void followUp(note, e.currentTarget);
                      }
                    }} />
                    <small id={`followup-hint-${note.id}`} className="hint">按 Ctrl/Cmd + Enter 发送追问</small>
                    <div className="actions">
                      <button type="button" disabled={pendingNoteId === note.id} aria-busy={pendingNoteId === note.id} onClick={(e) => {
                        const textarea = e.currentTarget.closest(".followup")?.querySelector("textarea");
                        if (textarea instanceof HTMLTextAreaElement) void followUp(note, textarea);
                      }}>{pendingNoteId === note.id ? "发送中…" : "追问并重新回答"}</button>
                      <button type="button" className="secondary" disabled={pendingNoteId === note.id} aria-busy={pendingNoteId === note.id} onClick={() => void regenerate(note)}>重新生成</button>
                    </div>
                  </div>
                )}
              </article>
            ))}
          </section>
        </aside>
      )}
    </div>
  );
}
