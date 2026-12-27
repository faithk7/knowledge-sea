"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { QUEUE_UPDATED_EVENT } from "../app/queue/QueueView";
import type { ArticleMeta } from "../lib/meta";
import { apiFetch } from "../desktop/api";
import { STARS_UPDATED_EVENT, setArticleStar } from "./StarButton";

type Entry = Pick<ArticleMeta, "slug" | "title" | "tags" | "starred">;
type Action = "rewrite" | "star" | "unstar";
type Report = { completed: number; skipped: number; failures: { article: Entry; reason: string }[] };

export function BulkActions({ busy, setBusy, close }: {
  busy: boolean;
  setBusy: (value: boolean) => void;
  close: () => void;
}) {
  const router = useRouter();
  const [articles, setArticles] = useState<Entry[]>();
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState(new Set<string>());
  const [action, setAction] = useState<Action>("rewrite");
  const [review, setReview] = useState(false);
  const [instruction, setInstruction] = useState("");
  const [useDeepWiki, setUseDeepWiki] = useState(false);
  const [progress, setProgress] = useState(0);
  const [report, setReport] = useState<Report>();

  useEffect(() => {
    const controller = new AbortController();
    apiFetch<{ articles: Entry[] }>("/api/articles/", controller.signal)
      .then((data) => setArticles(data.articles))
      .catch((err) => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, []);

  const needle = filter.trim().normalize("NFKC").toLowerCase();
  const visible = articles?.filter((a) => [a.title, a.slug, ...a.tags].join(" ").normalize("NFKC").toLowerCase().includes(needle)) ?? [];
  const chosen = articles?.filter((a) => selected.has(a.slug)) ?? [];
  const rewrite = action === "rewrite";
  const label = rewrite ? "重新生成" : action === "star" ? "添加星标" : "取消星标";

  const submit = async (entries: Entry[]) => {
    if (busy || !entries.length) return;
    setBusy(true);
    setProgress(0);
    const outcome: Report = { completed: report?.completed ?? 0, skipped: report?.skipped ?? 0, failures: [] };
    for (const article of entries) {
      try {
        if (rewrite) {
          const response = await fetch(`/api/articles/${encodeURIComponent(article.slug)}/rewrite/`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-knowledge-sea-mutation": "1" },
            signal: AbortSignal.timeout(15000),
            body: JSON.stringify({ instruction: instruction.trim(), noteIds: [], includeReplies: false,
              useDeepWiki, markNotesResolved: false, clearNotes: false }),
          });
          const data = await response.json();
          if (!response.ok || !data.job) throw new Error(data.error || "提交失败");
          if (data.deduplicated) outcome.skipped++;
          else outcome.completed++;
        } else {
          await setArticleStar(article.slug, action === "star");
          outcome.completed++;
        }
      } catch (cause) {
        outcome.failures.push({ article, reason: cause instanceof Error ? cause.message : "请求失败" });
      }
      setProgress((count) => count + 1);
    }
    setReport(outcome);
    setBusy(false);
    if (rewrite) window.dispatchEvent(new Event(QUEUE_UPDATED_EVENT));
    else {
      window.dispatchEvent(new Event(STARS_UPDATED_EVENT));
      router.refresh();
    }
  };

  if (error) return <p role="alert" className="error">{error}</p>;
  if (busy) {
    const total = report?.failures.length ?? chosen.length;
    return <div role="status">正在{rewrite ? "加入队列" : label}… {progress} / {total}
      <div className="bulk-progress"><div style={{ width: `${progress / total * 100}%` }} /></div>
    </div>;
  }
  if (report) return (
    <>
      <p role="status">{rewrite ? `已加入队列 ${report.completed} 篇，跳过已有任务 ${report.skipped} 篇` :
        `已为 ${report.completed} 篇文章${label}`}，失败 {report.failures.length} 篇。</p>
      {report.failures.length > 0 && (
        <ul className="library-list error">
          {report.failures.map(({ article, reason }) => <li key={article.slug}>{article.title} · {reason}</li>)}
        </ul>
      )}
      <div className="actions">
        {rewrite && <Link href="/queue/" onClick={close}>查看队列</Link>}
        {report.failures.length > 0 && <button type="button" onClick={() => void submit(report.failures.map((f) => f.article))}>仅重试失败项</button>}
      </div>
    </>
  );

  if (review) return (
    <>
      <h3 tabIndex={-1} autoFocus>{label} · {chosen.length} 篇文章</h3>
      <details>
        <summary>查看已选文章</summary>
        <ul className="library-list">{chosen.map((a) => <li key={a.slug}>{a.title}</li>)}</ul>
      </details>
      {rewrite && <>
        <p className="hint">逐篇加入队列，自动跳过正在排队或改写的文章。生成成功后将替换原文，保留原链接和笔记。笔记不会发给模型。</p>
        <label className="library-instruction">统一改写指令（可选）
          <textarea rows={3} maxLength={20000} value={instruction} onChange={(event) => setInstruction(event.target.value)}
            placeholder="留空使用最新的默认改写指令" />
        </label>
        <label className="check"><input type="checkbox" checked={useDeepWiki} onChange={(event) => setUseDeepWiki(event.target.checked)} />结合仓库源码核对 (DeepWiki)</label>
      </>}
      <div className="library-line library-footer">
        <button className="secondary" type="button" onClick={() => setReview(false)}>返回选择</button>
        <button type="button" onClick={() => void submit(chosen)}>{rewrite ? "确认加入队列" : `确认${label}`}（{chosen.length}）</button>
      </div>
    </>
  );

  return (
    <div className="search">
      <div className="row">
        <input aria-label="筛选文章" type="search" placeholder="按标题、路径或标签筛选" value={filter}
          onChange={(event) => setFilter(event.target.value)} />
      </div>
      <div className="library-line hint">
        <button type="button" className="linklike" disabled={!visible.length} onClick={() => setSelected(new Set([...selected, ...visible.map((a) => a.slug)]))}>
          {needle ? "全选匹配项" : "全选文章"}（{visible.length}）
        </button>
        <span role="status">已选 {selected.size} 篇</span>
        <button type="button" className="linklike" disabled={!selected.size} onClick={() => setSelected(new Set())}>清空选择</button>
      </div>
      <div className="library-list" role="group" aria-label="选择文章">
        {!articles ? <p role="status">加载中…</p> : !visible.length && <p>没有匹配的文章</p>}
        {visible.map(({ slug, title, starred }) => (
          <label key={slug} className="check">
            <input type="checkbox" checked={selected.has(slug)} onChange={(event) => {
              const next = new Set(selected);
              if (event.target.checked) next.add(slug);
              else next.delete(slug);
              setSelected(next);
            }} />
            {starred && <span aria-label="已星标">★</span>}{title}
          </label>
        ))}
      </div>
      <div className="library-line library-footer">
        <select aria-label="批量操作类型" value={action} onChange={(event) => setAction(event.target.value as Action)}>
          <option value="rewrite">重新生成</option>
          <option value="star">添加星标</option>
          <option value="unstar">取消星标</option>
        </select>
        <button type="button" disabled={!chosen.length} onClick={() => setReview(true)}>下一步（{chosen.length}）</button>
      </div>
    </div>
  );
}
