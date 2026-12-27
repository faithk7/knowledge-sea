"use client";

import Link from "next/link";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { HarnessProfile } from "../../lib/harness/types";
import type { Job, Topic } from "../../lib/store/types";
import { jobLabels, QUEUE_UPDATED_EVENT } from "../queue/QueueView";

type Term = { id: string; label: string };
type DuplicateTarget = { href: string; label: string } | null;

function duplicateTargetFrom(result: unknown): DuplicateTarget {
  if (!result || typeof result !== "object") return null;
  const body = result as { existingArticle?: { slug?: unknown }; existingJob?: { id?: unknown } };
  if (typeof body.existingArticle?.slug === "string") {
    return { href: `/articles/${encodeURIComponent(body.existingArticle.slug)}/`, label: "查看已有文章" };
  }
  if (typeof body.existingJob?.id === "string") {
    return { href: `/queue/?job=${encodeURIComponent(body.existingJob.id)}`, label: "查看队列任务" };
  }
  return null;
}

function topicSummaryText(topic: Topic): string {
  const prompt = topic.prompt.replace(/\s+/g, " ").trim();
  const isDefaultPrompt = prompt.startsWith("请深入分析所关联的 GitHub 仓库")
    || prompt.includes("高密度可视化 + 可复现核心代码");
  if (!isDefaultPrompt && prompt) return prompt.length > 160 ? `${prompt.slice(0, 160)}…` : prompt;
  if (Array.isArray(topic.repos) && topic.repos.length > 0) {
    const names = topic.repos
      .filter((repo) => typeof repo === "string" && repo.trim().length > 0)
      .map((repo) => repo.replace(/^https?:\/\/github\.com\//i, "").replace(/\/+$/, ""));
    if (names.length > 0) return `源码深度导读 · ${names.join("、")}`;
  }
  return "默认源码深度导读（架构图解 + 核心代码片段）";
}

export function ExploreView({ showTopicPool = false, onSubmitted }: {
  showTopicPool?: boolean;
  onSubmitted?: (message: string) => void;
}) {
  const local = process.env.NEXT_PUBLIC_LOCAL_SERVICE === "1";
  const hintId = useId();
  const repos = useRef<HTMLTextAreaElement>(null);
  const [profiles, setProfiles] = useState<HarnessProfile[]>([]);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [topicsTerms, setTopicsTerms] = useState<Term[]>([]);
  const [tagsTerms, setTagsTerms] = useState<Term[]>([]);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [enqueue, setEnqueue] = useState(true);
  const [pendingTopicId, setPendingTopicId] = useState<string | null>(null);
  const [duplicateTarget, setDuplicateTarget] = useState<DuplicateTarget>(null);

  const loadOptions = useCallback(async () => {
    const [profilesResponse, taxonomyResponse] = await Promise.all([fetch("/api/profiles/"), fetch("/api/taxonomy/")]);
    if (profilesResponse.ok) setProfiles((await profilesResponse.json()).profiles);
    if (taxonomyResponse.ok) {
      const taxonomy = await taxonomyResponse.json();
      setTopicsTerms(taxonomy.topics); setTagsTerms(taxonomy.tags);
    }
  }, []);

  const loadTopics = useCallback(async () => {
    const response = await fetch("/api/topics/");
    if (response.ok) {
      const data = await response.json();
      setTopics(data.topics); setJobs(data.jobs);
    }
  }, []);

  useEffect(() => {
    if (!local) return;
    if (repos.current?.closest("dialog[open]")) repos.current.focus();
    void loadOptions();
    if (!showTopicPool) return;
    void loadTopics();
    const timer = setInterval(() => void loadTopics(), 4000);
    return () => clearInterval(timer);
  }, [loadOptions, loadTopics, local, showTopicPool]);

  if (!local) return <div className="empty-state"><h1>静态只读模式</h1><p>请在桌面应用中提交研究任务。</p><Link href="/">继续阅读</Link></div>;

  const submit = async (form: HTMLFormElement) => {
    if (busy) return;
    const data = new FormData(form);
    setBusy(true); setError(""); setStatus(""); setDuplicateTarget(null);
    try {
      const response = await fetch("/api/topics/", {
        method: "POST", headers: { "content-type": "application/json", "x-knowledge-sea-mutation": "1" },
        body: JSON.stringify({
          title: String(data.get("title") ?? ""), prompt: String(data.get("prompt") ?? ""),
          repos: String(data.get("repos") ?? "").split(/\s+/).map((x) => x.trim()).filter(Boolean),
          profileId: String(data.get("profileId") ?? "deep-research-default"),
          suggestedTopics: data.getAll("suggestedTopics").map(String), suggestedTags: data.getAll("suggestedTags").map(String),
          enqueue,
        }),
      });
      const result = await response.json();
      if (!response.ok) {
        setDuplicateTarget(response.status === 409 ? duplicateTargetFrom(result) : null);
        throw new Error(result.error ?? "创建失败");
      }
      form.reset();
      setEnqueue(true);
      setDuplicateTarget(null);
      const message = enqueue ? "研究任务已提交并加入队列" : "研究主题已保存到待研究列表";
      if (onSubmitted) onSubmitted(message);
      else setStatus(message);
      window.dispatchEvent(new Event(QUEUE_UPDATED_EVENT));
      if (showTopicPool) await loadTopics();
    } catch (e) { setError(e instanceof Error ? e.message : "创建失败"); }
    finally { setBusy(false); }
  };

  const enqueueTopic = async (topic: Topic) => {
    if (pendingTopicId === topic.id) return;
    setPendingTopicId(topic.id); setError(""); setStatus(""); setDuplicateTarget(null);
    try {
      const response = await fetch(`/api/topics/${topic.id}/enqueue/`, { method: "POST", headers: { "x-knowledge-sea-mutation": "1" } });
      const result = await response.json();
      if (!response.ok) {
        setDuplicateTarget(response.status === 409 ? duplicateTargetFrom(result) : null);
        throw new Error(result.error ?? "加入队列失败");
      }
      setDuplicateTarget(null);
      setStatus(`「${topic.title}」已加入生成队列`);
      window.dispatchEvent(new Event(QUEUE_UPDATED_EVENT));
      await loadTopics();
    } catch (e) { setError(e instanceof Error ? e.message : "加入队列失败"); }
    finally { setPendingTopicId((current) => current === topic.id ? null : current); }
  };

  return (
    <>
      {showTopicPool && <>
        <h1>探索与主题池</h1>
        <p className="page-sub">发起新的源码研究，或把已有研究方向加入生成队列</p>
      </>}
      <form className="panel" aria-label="新建研究任务" onInput={() => setStatus("")} onKeyDown={(event) => {
        if (event.defaultPrevented || event.nativeEvent.isComposing) return;
        if (event.key === "Enter" && event.metaKey && !event.altKey && !event.ctrlKey && !event.shiftKey) {
          event.preventDefault();
          if (!event.repeat && !busy) event.currentTarget.requestSubmit();
          return;
        }
        if (event.key !== "Escape") return;
        const panel = (event.target as HTMLElement).closest<HTMLDetailsElement>("details[open]");
        if (!panel) return;
        event.preventDefault();
        panel.open = false;
        panel.querySelector("summary")?.focus();
      }} onSubmit={(e) => { e.preventDefault(); void submit(e.currentTarget); }}>
        {showTopicPool && <h2>提交源码研究任务</h2>}
        <label>GitHub 仓库链接<textarea ref={repos} name="repos" rows={2} placeholder="https://github.com/owner/repo" aria-describedby={hintId} /></label>
        <small id={hintId} className="hint">每行一个链接，最多 5 个。</small>
        <details>
          <summary>自定义研究选项</summary>
          <div className="research-options">
            <label>研究主题<input name="title" maxLength={160} placeholder="留空时使用仓库名称" /></label>
            <label>研究要求<textarea name="prompt" rows={4} maxLength={20000} placeholder="留空时以高密度 Mermaid 图解 + 可复现核心源码片段拆解架构、核心链路、状态边界与关键机制。" /></label>
            <label>研究配置<select name="profileId" defaultValue="deep-research-default">{profiles.map((p) => <option key={p.id} value={p.id}>{p.id} · {p.model}</option>)}</select></label>
            <fieldset><legend>建议主题分类</legend>{topicsTerms.map((t) => <label className="check" key={t.id}><input type="checkbox" name="suggestedTopics" value={t.id} />{t.label}</label>)}</fieldset>
            <fieldset><legend>建议标签</legend>{tagsTerms.map((t) => <label className="check" key={t.id}><input type="checkbox" name="suggestedTags" value={t.id} />{t.label}</label>)}</fieldset>
          </div>
        </details>
        <div className="research-actions">
          <label className="check"><input type="checkbox" name="enqueue" checked={enqueue} onChange={event => setEnqueue(event.target.checked)} />立即加入生成队列</label>
          <button type="submit" aria-keyshortcuts="Meta+Enter" aria-disabled={busy} aria-busy={busy}>
            {busy ? "提交中…" : <>{enqueue ? "提交研究任务" : "保存到主题池"} <span aria-hidden="true">⌘↵</span></>}
          </button>
        </div>
      </form>
      <div role="status" aria-atomic="true">{status}</div>
      {error && <p className="error" role="alert">
        {error}
        {duplicateTarget && <>{" "}<Link href={duplicateTarget.href} onClick={(e) => e.currentTarget.closest("dialog")?.close()}>{duplicateTarget.label}</Link></>}
      </p>}
      {showTopicPool && (
        <section className="topic-pool">
          <h2>主题池 <span className="status-badge">{topics.filter(t => t.status === "running").length} 个研究进行中</span></h2>
          {topics.length === 0 ? <p className="empty-state">还没有研究主题。取消勾选「立即加入生成队列」即可保存研究方向。</p> : <div className="list">{topics.map((topic) => {
            const job = jobs.find((j) => j.id === topic.latestJobId);
            const pending = pendingTopicId === topic.id;
            return <article className="card" key={topic.id}>
              <h3>{topic.resultSlug ? <Link href={`/articles/${topic.resultSlug}/`}>{topic.title}</Link> : topic.title}</h3>
              <p className="topic-summary">{topicSummaryText(topic)}</p>
              <div className="meta">
                <span className={`status-badge ${topic.status}`}>{topic.status === "backlog" ? "待研究" : jobLabels[topic.status]}</span>
                {job && <Link href={`/queue/?job=${job.id}`} title={jobLabels[job.status]}>查看任务</Link>}
                {topic.resultSlug && <Link href={`/articles/${topic.resultSlug}/`}>阅读成果</Link>}
                {topic.status === "backlog" && <button type="button" className="secondary" disabled={pending} aria-busy={pending} onClick={() => void enqueueTopic(topic)}>{pending ? "加入中…" : "加入队列"}</button>}
              </div>
            </article>;
          })}</div>}
        </section>
      )}
    </>
  );
}
