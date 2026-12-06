"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Note, NoteReply } from "../lib/store/types";
import { renderArticleDiagrams } from "./article-diagrams";


function textWithoutControls(element: Element): string {
  const clone = element.cloneNode(true) as Element;
  clone.querySelectorAll("button").forEach((button) => button.remove());
  return (clone.textContent ?? "").replace(/\s+/g, " ").trim();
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
  const [open, setOpen] = useState(false);
  const [notes, setNotes] = useState<Note[]>([]);
  const [replies, setReplies] = useState<NoteReply[]>([]);
  const [locatedIds, setLocatedIds] = useState<Set<string>>(() => new Set());
  const [selection, setSelection] = useState<SelectionState | null>(null);
  const [body, setBody] = useState("");
  const [kind, setKind] = useState<"note" | "question">("note");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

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
      setOpen(true);
    };
    document.addEventListener("mouseup", onMouseUp);
    return () => document.removeEventListener("mouseup", onMouseUp);
  }, [local]);

  const submitNote = async () => {
    if (!body.trim()) return;
    setBusy(true); setError("");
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
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };

  const ask = async (noteId: string) => {
    const response = await fetch(`/api/notes/${encodeURIComponent(noteId)}/ask/`, { method: "POST", headers: { "x-knowledge-sea-mutation": "1" } });
    if (!response.ok) throw new Error((await response.json()).error ?? "提问失败");
    await load();
  };

  const followUp = async (note: Note, input: HTMLTextAreaElement) => {
    const value = input.value.trim();
    if (!value) return;
    const response = await fetch(`/api/notes/${encodeURIComponent(note.id)}/replies/`, {
      method: "POST", headers: { "content-type": "application/json", "x-knowledge-sea-mutation": "1" }, body: JSON.stringify({ body: value }),
    });
    if (!response.ok) return alert((await response.json()).error ?? "追问失败");
    input.value = "";
    await ask(note.id);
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
      button.onclick = () => {
        const text = textWithoutControls(block);
        setSelection({
          blockId: block.getAttribute("data-block-id") ?? undefined,
          quoteExact: text.slice(0, 120),
          text: text.slice(0, 240),
        });
        setOpen(true);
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
      marker.onclick = () => setOpen(true);
      block.appendChild(marker);
    }
    setLocatedIds(found);
    return () => { root.querySelectorAll(".note-marker").forEach((x) => x.remove()); };
  }, [notes, html, local]);

  const mutateNote = async (note: Note, patch: { body?: string; status?: Note["status"] }) => {
    const response = await fetch(`/api/notes/${encodeURIComponent(note.id)}/`, {
      method: "PATCH", headers: { "content-type": "application/json", "x-knowledge-sea-mutation": "1" }, body: JSON.stringify(patch),
    });
    if (!response.ok) return alert((await response.json()).error ?? "更新失败");
    await load();
  };
  const editNote = async (note: Note) => {
    const next = window.prompt("编辑笔记 / 问题", note.body);
    if (next?.trim()) await mutateNote(note, { body: next.trim() });
  };
  const removeNote = async (note: Note) => {
    if (!window.confirm("删除这条笔记或整个问答线程？")) return;
    const response = await fetch(`/api/notes/${encodeURIComponent(note.id)}/`, { method: "DELETE", headers: { "x-knowledge-sea-mutation": "1" } });
    if (!response.ok && response.status !== 204) return alert((await response.json()).error ?? "删除失败");
    await load();
  };
  const promote = async (note: Note) => {
    const response = await fetch(`/api/notes/${encodeURIComponent(note.id)}/promote/`, { method: "POST", headers: { "x-knowledge-sea-mutation": "1" } });
    const data = await response.json();
    if (!response.ok) return alert(data.error ?? "升格失败");
    alert("已加入主题生成队列");
  };

  const noteReplies = (id: string) => replies.filter((r) => r.noteId === id);
  const scrollToNote = (note: Note) => {
    locateBlock(note)?.scrollIntoView({ behavior: "smooth", block: "center" });
  };

  if (!local) return <div className="prose" ref={proseRef} dangerouslySetInnerHTML={{ __html: html }} />;

  return (
    <div className="workbench">
      <div className="prose" ref={proseRef} dangerouslySetInnerHTML={{ __html: html }} />
      <button type="button" className="drawer-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
        {open ? "收起笔记" : `笔记 / 问答（${notes.length}）`}
      </button>
      {open && (
        <aside className="note-drawer" aria-label="文章笔记与问答">
          <section>
            <h2>新建{selection?.text ? "锚定笔记" : "笔记"}</h2>
            {selection?.text && <blockquote>{selection.text.slice(0, 240)}</blockquote>}
            <div className="search-flags">
              <label className="check"><input type="radio" checked={kind === "note"} onChange={() => setKind("note")} />笔记</label>
              <label className="check"><input type="radio" checked={kind === "question"} onChange={() => setKind("question")} />问题</label>
            </div>
            <textarea value={body} onChange={(e) => setBody(e.target.value)} rows={4} placeholder="记录想法，或向文章与关联仓库提问…" />
            <div className="actions">
              <button type="button" disabled={busy || !body.trim()} onClick={() => void submitNote()}>{kind === "question" ? "保存并提问" : "保存笔记"}</button>
              {selection && <button type="button" className="secondary" onClick={() => setSelection(null)}>清除选区</button>}
            </div>
            {error && <p className="error">{error}</p>}
          </section>
          <section>
            <h2>全部笔记</h2>
            {notes.length === 0 ? <p className="hint">还没有笔记。选中正文文字即可创建锚定笔记或提问。</p> : notes.map((note) => (
              <article key={note.id} className={`note ${note.kind}`}>
                <header>
                  <strong>{note.kind === "question" ? "问题" : "笔记"}</strong>
                  <span className="status-badge">{note.status}</span>
                  {locatedIds.has(note.id) && <button type="button" className="linklike" onClick={() => scrollToNote(note)}>定位</button>}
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
                  <button type="button" className="linklike" onClick={() => void editNote(note)}>编辑</button>
                  {note.status !== "resolved" && <button type="button" className="linklike" onClick={() => void mutateNote(note, { status: "resolved" })}>标记已解决</button>}
                  {note.kind === "question" && <button type="button" className="linklike" onClick={() => void promote(note)}>升格为主题</button>}
                  <button type="button" className="linklike danger" onClick={() => void removeNote(note)}>删除</button>
                </div>
                {note.kind === "question" && (
                  <div className="followup">
                    <textarea rows={2} placeholder="追问或补充约束…" onKeyDown={(e) => {
                      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void followUp(note, e.currentTarget);
                    }} />
                    <div className="actions">
                      <button type="button" onClick={(e) => {
                        const textarea = e.currentTarget.parentElement?.previousElementSibling;
                        if (textarea instanceof HTMLTextAreaElement) void followUp(note, textarea);
                      }}>追问并重新回答</button>
                      <button type="button" className="secondary" onClick={() => void ask(note.id).then(load)}>重新生成</button>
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
