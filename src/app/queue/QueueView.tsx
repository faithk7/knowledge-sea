"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { Job, JobLog, JobStatus } from "../../lib/store/types";

function parseJobData(json: string | null): Record<string, unknown> | null {
  try { return JSON.parse(json ?? "null"); } catch { return null; }
}

type JobAction = "cancel" | "retry" | "up" | "down";

function duration(seconds: number) {
  const s = Math.max(0, Math.floor(seconds));
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map(n => String(n).padStart(2, "0")).join(":");
}

function AttemptClock({ job, now }: { job: Job; now: number }) {
  if (job.status !== "running" || !job.attemptStartedAt || !job.lastActivityAt || !job.timeoutSec) return null;
  const elapsed = (now - Date.parse(job.attemptStartedAt)) / 1000;
  const quiet = (now - Date.parse(job.lastActivityAt)) / 1000;
  return (
    <div className="meta">
      <span>本次已运行 {duration(elapsed)}</span>
      <time dateTime={job.lastActivityAt}>最近进展 {new Date(job.lastActivityAt).toLocaleTimeString()}</time>
      {job.idleTimeoutSec && <span>无进展倒计时 {duration(job.idleTimeoutSec - quiet)}</span>}
      <span>本次剩余 {duration(job.timeoutSec - elapsed)}</span>
    </div>
  );
}

export const QUEUE_UPDATED_EVENT = "knowledge-sea:queue-updated";

export const jobLabels = { running: "进行中", queued: "排队中", done: "已完成", failed: "失败", cancelled: "已取消" };

const actionMessages: Record<JobAction, string> = {
  cancel: "任务已取消",
  retry: "任务已重新排队",
  up: "任务优先级已上调",
  down: "任务优先级已下调",
};

export function QueueView({ articleTitles }: { articleTitles: Record<string, string> }) {
  const local = process.env.NEXT_PUBLIC_LOCAL_SERVICE === "1";
  const [filter, setFilter] = useState<JobStatus | "all">("all");
  const [loadError, setLoadError] = useState(false);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [now, setNow] = useState(0);
  const [logs, setLogs] = useState<Record<string, JobLog[]>>({});
  const [expanded, setExpanded] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [pending, setPending] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [retryEditor, setRetryEditor] = useState<{ jobId: string; profileId: string; prompt: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/jobs/");
      if (!response.ok) throw new Error();
      setJobs((await response.json()).jobs);
      setNow(Date.now());
      setLoadError(false);
    } catch {
      setLoadError(true);
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    if (!local) return;
    void load();
    const refreshNow = () => void load();
    window.addEventListener(QUEUE_UPDATED_EVENT, refreshNow);
    const timer = setInterval(() => void load(), 3000);
    return () => {
      window.removeEventListener(QUEUE_UPDATED_EVENT, refreshNow);
      clearInterval(timer);
    };
  }, [load, local]);

  const hasRunningJobs = jobs.some((job) => job.status === "running");
  useEffect(() => {
    if (!local || !hasRunningJobs) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasRunningJobs, local]);

  const expandedStatus = jobs.find((job) => job.id === expanded)?.status;
  useEffect(() => {
    if (!local || !expanded) return;
    const controller = new AbortController();
    const live = expandedStatus === "running" || expandedStatus === "queued";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      try {
        const response = await fetch(`/api/jobs/${encodeURIComponent(expanded)}/`, { signal: controller.signal });
        if (response.ok) {
          const data = await response.json();
          if (!controller.signal.aborted) setLogs((current) => ({ ...current, [expanded]: data.logs }));
        }
      } catch {
        // A temporary request failure will be retried on the next poll.
      } finally {
        if (live && !controller.signal.aborted) timer = setTimeout(() => void refresh(), 3000);
      }
    };
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [expanded, expandedStatus, local]);

  const cancelDelete = useCallback(() => {
    setConfirmDelete(null);
    document.getElementById(`job-delete-${confirmDelete}`)?.focus();
  }, [confirmDelete]);

  const cancelRetryEditor = useCallback(() => {
    if (!retryEditor) return;
    const jobId = retryEditor.jobId;
    setRetryEditor(null);
    document.getElementById(`job-retry-adjust-${jobId}`)?.focus();
  }, [retryEditor]);

  useEffect(() => {
    if (!expanded && !confirmDelete && !retryEditor) return;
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
      if (confirmDelete) return cancelDelete();
      if (retryEditor) return cancelRetryEditor();
      const trigger = document.getElementById(`job-log-toggle-${expanded}`);
      setExpanded(null);
      trigger?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [expanded, confirmDelete, retryEditor, cancelDelete, cancelRetryEditor]);

  if (!local) return <div className="empty-state"><h1>队列不可用</h1><p>静态导出版本为只读。请在桌面应用中打开队列。</p><Link href="/">返回阅读</Link></div>;

  const visibleJobs = filter === "all" ? jobs : jobs.filter(job => job.status === filter);
  const create = () => window.dispatchEvent(new Event("knowledge-sea:create"));

  const runJobAction = async (job: Job, key: string, body: object, message: string) => {
    const pendingKey = `${job.id}:${key}`;
    if (pending === pendingKey) return;
    setPending(pendingKey); setError(""); setStatus("");
    try {
      const response = await fetch(`/api/jobs/${encodeURIComponent(job.id)}/`, {
        method: "POST", headers: { "content-type": "application/json", "x-knowledge-sea-mutation": "1" }, body: JSON.stringify(body),
      });
      const data = await response.json().catch(() => null) as { error?: string } | null;
      if (!response.ok) throw new Error(data?.error ?? "任务操作失败");
      await load();
      setStatus(message);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "任务操作失败");
      return false;
    } finally { setPending((current) => current === pendingKey ? null : current); }
  };

  const action = async (job: Job, actionName: JobAction) => {
    setConfirmDelete(null);
    await runJobAction(job, actionName, { action: actionName }, actionMessages[actionName]);
  };
  const deleteRecord = async (job: Job) => {
    const deleted = await runJobAction(job, "delete", { action: "delete" }, "已删除任务记录和运行日志");
    if (!deleted) return;
    setConfirmDelete((id) => id === job.id ? null : id);
    setRetryEditor((editor) => editor?.jobId === job.id ? null : editor);
    setExpanded((id) => id === job.id ? null : id);
    setLogs((current) => {
      const next = { ...current };
      delete next[job.id];
      return next;
    });
  };
  const openAdjustedRetry = (job: Job) => {
    setConfirmDelete(null);
    setError(""); setStatus("");
    setRetryEditor({
      jobId: job.id,
      profileId: job.profileId,
      prompt: job.type === "generate_article" ? String(parseJobData(job.payloadJson)?.prompt ?? "") : "",
    });
  };

  const submitAdjustedRetry = async (job: Job) => {
    if (!retryEditor || retryEditor.jobId !== job.id) return;
    const body: { action: "retry"; profileId?: string; prompt?: string } = { action: "retry" };
    const profileId = retryEditor.profileId.trim();
    if (profileId && profileId !== job.profileId) body.profileId = profileId;
    if (job.type === "generate_article") {
      const currentPrompt = String(parseJobData(job.payloadJson)?.prompt ?? "");
      if (retryEditor.prompt.trim() && retryEditor.prompt !== currentPrompt) body.prompt = retryEditor.prompt;
    }
    if (await runJobAction(job, "adjusted-retry", body, "已按调整后的参数重新排队")) setRetryEditor(null);
  };

  return (
    <>
      <div className="page-head">
        <div><h1>任务队列</h1><p className="page-sub">查看研究、改写与发布任务的进度和结果</p></div>
        <button type="button" aria-haspopup="dialog" onClick={create}>＋ 新建研究任务 <kbd>⌘N</kbd></button>
      </div>
      <h2 className="sr-only">任务列表</h2>
      <div className="queue-tabs segments" role="group" aria-label="按任务状态筛选">
        {(["all", "running", "queued", "done", "failed", "cancelled"] as const).map(value => (
          <button type="button" key={value} aria-pressed={filter === value}
            onClick={() => { setFilter(value); setConfirmDelete(null); setExpanded(null); }}>
            {value === "all" ? "全部" : jobLabels[value]}
            <span>{value === "all" ? jobs.length : jobs.filter(job => job.status === value).length}</span>
          </button>
        ))}
      </div>
      {loadError && <p className="error" role="alert">任务列表加载失败，正在重试…</p>}
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">{status}</p>
      {error && <p className="error" role="alert">{error}</p>}
      {!loaded ? <p className="hint" role="status" aria-live="polite">加载中…</p> : visibleJobs.length === 0 ? !loadError && (
        <div className="empty-state">
          <h2>{jobs.length ? "没有符合条件的任务" : "队列为空"}</h2>
          <p>提交研究任务后，可在这里查看进度、日志与结果。</p>
          {jobs.length ? <button type="button" onClick={() => setFilter("all")}>查看全部任务</button> :
            <button type="button" onClick={create}>新建研究任务</button>}
        </div>
      ) : (
        <div className="list job-list">{visibleJobs.map((job) => {
          const result = job.status === "done" ? parseJobData(job.resultJson) : null;
          const payloadData = parseJobData(job.payloadJson);
          const payloadSlug = typeof payloadData?.slug === "string" ? payloadData.slug : "";
          const slug = (typeof result?.slug === "string" ? result.slug : "") || (job.type === "publish_baidu_ku" ? payloadSlug : "");
          const payloadTitle = typeof payloadData?.title === "string" ? payloadData.title.trim() : "";
          const resultTitle = typeof result?.title === "string" ? result.title.trim() : "";
          const publishedTitle = (Object.hasOwn(articleTitles, slug) ? articleTitles[slug] : "") || resultTitle;
          const rewriteSlug = payloadSlug;
          const titleSlug = slug || (job.type === "rewrite_article" && rewriteSlug && Object.hasOwn(articleTitles, rewriteSlug) ? rewriteSlug : "");
          const rewriteTitle = rewriteSlug && Object.hasOwn(articleTitles, rewriteSlug) ? articleTitles[rewriteSlug] : rewriteSlug;
          const kuPublishTitle = publishedTitle || payloadTitle || payloadSlug || "文章";
          const title = job.type === "generate_article"
            ? publishedTitle || payloadTitle || "生成文章"
            : job.type === "rewrite_article"
              ? `改写：${rewriteTitle || publishedTitle || "文章"}`
              : job.type === "publish_baidu_ku"
                ? `${payloadData?.mode === "update" ? "重新发布到 Ku" : "发布到 Ku"}：${kuPublishTitle}`
                : job.type;
          const kuDocUrl = job.type === "publish_baidu_ku" && typeof result?.docUrl === "string" ? result.docUrl.trim() : "";
          const kuDocId = job.type === "publish_baidu_ku" && typeof result?.docId === "string" ? result.docId.trim() : "";
          const kuDocLink = /^https?:\/\//i.test(kuDocUrl) ? kuDocUrl : "";
          const jobBusy = pending?.startsWith(`${job.id}:`) ?? false;
          const pendingKey = (key: string) => pending === `${job.id}:${key}`;
          const isExpanded = expanded === job.id;
          const finished = job.status === "done" || job.status === "failed" || job.status === "cancelled";
          const confirming = confirmDelete === job.id && finished;
          const toggleId = `job-log-toggle-${job.id}`;
          const logsId = `job-logs-${job.id}`;
          return (
            <article className="card" key={job.id}>
              <h3><span className={`status-badge ${job.status}`}>{jobLabels[job.status]}</span>{titleSlug ? <Link href={`/articles/${titleSlug}/`}>{title}</Link> : title}</h3>
              <div className="meta">
                {job.finishedAt ? <time>结束 {new Date(job.finishedAt).toLocaleString()}</time> :
                  <time>创建 {new Date(job.createdAt).toLocaleString()}</time>}
                <span>{job.profileId}</span>
                {(!finished || isExpanded) && <span>优先级 {job.priority}</span>}
                <span>尝试 {job.attempts}/{job.maxAttempts}</span>
                {job.rateLimitRetries > 0 && <span>限流重试 {job.rateLimitRetries} 次</span>}
                {isExpanded && job.finishedAt && <time>创建 {new Date(job.createdAt).toLocaleString()}</time>}
                {isExpanded && job.startedAt && <time>开始 {new Date(job.startedAt).toLocaleString()}</time>}
              </div>
              <AttemptClock job={job} now={now} />
              {job.status === "queued" && job.rateLimitWaitMs > 0 && !job.error && (
                <p className="hint" role="status">
                  模型服务限流（429），预计 <time dateTime={job.runAfter}>{new Date(job.runAfter).toLocaleString()}</time> 后{job.rateLimitRetries ? "重试" : "开始"}
                </p>
              )}
              {job.error && <p className="error" role="alert">{job.error}</p>}
              {job.type === "publish_baidu_ku" && job.status === "done" && (kuDocUrl || kuDocId) && (
                <p className="hint">
                  Ku 文档：{kuDocLink ? <a href={kuDocLink} target="_blank" rel="noreferrer">{kuDocUrl}</a> : (kuDocUrl || "链接缺失")}
                  {kuDocId ? ` · docId：${kuDocId}` : ""}
                </p>
              )}
              <div className="actions">
                {(job.status === "queued" || job.status === "running") && <button type="button" className="secondary" disabled={jobBusy} aria-busy={pendingKey("cancel")} onClick={() => void action(job, "cancel")}>{pendingKey("cancel") ? "处理中…" : "取消"}</button>}
                {(job.status === "failed" || job.status === "cancelled") && <><button type="button" disabled={jobBusy} aria-busy={pendingKey("retry")} onClick={() => void action(job, "retry")}>{pendingKey("retry") ? "处理中…" : "重试"}</button><button type="button" className="secondary" id={`job-retry-adjust-${job.id}`} disabled={jobBusy} aria-busy={pendingKey("adjusted-retry")} aria-expanded={retryEditor?.jobId === job.id} aria-controls={`retry-editor-${job.id}`} onClick={() => openAdjustedRetry(job)}>{pendingKey("adjusted-retry") ? "处理中…" : "调整后重试"}</button></>}
                {kuDocLink && <a href={kuDocLink} target="_blank" rel="noreferrer">查看如流文档 ↗</a>}
                {slug && <Link href={`/articles/${slug}/`}>{job.type === "publish_baidu_ku" ? "阅读原文" : "阅读成果"}</Link>}
                {job.status === "queued" && <><button type="button" className="secondary" disabled={jobBusy} aria-busy={pendingKey("up")} onClick={() => void action(job, "up")}>{pendingKey("up") ? "处理中…" : "上调"}</button><button type="button" className="secondary" disabled={jobBusy} aria-busy={pendingKey("down")} onClick={() => void action(job, "down")}>{pendingKey("down") ? "处理中…" : "下调"}</button></>}
                <button type="button" className="secondary" id={toggleId} aria-expanded={isExpanded} aria-controls={logsId} onClick={() => setExpanded(isExpanded ? null : job.id)}>{isExpanded ? "收起详情" : "详情与日志"}</button>
                {finished && (
                  <button type="button" className="secondary delete-record" id={`job-delete-${job.id}`}
                    aria-label={`删除记录：${title}`} aria-expanded={confirming} disabled={jobBusy}
                    onClick={() => setConfirmDelete(confirming ? null : job.id)}>删除记录</button>
                )}
              </div>
              {confirming && (
                <div className="actions delete-confirmation" role="group" aria-label={`删除任务记录：${title}`}>
                  <span className="hint">将永久删除本机的这条记录和运行日志，保留文章和笔记。</span>
                  <button type="button" className="secondary" autoFocus disabled={jobBusy} onClick={cancelDelete}>取消</button>
                  <button type="button" className="secondary delete-record" disabled={jobBusy}
                    aria-busy={pendingKey("delete")} onClick={() => void deleteRecord(job)}>
                    {pendingKey("delete") ? "删除中…" : "确认删除"}
                  </button>
                </div>
              )}
              {!confirming && retryEditor?.jobId === job.id && (
                <div className="panel retry-editor" id={`retry-editor-${job.id}`}>
                  <label htmlFor={`retry-profile-${job.id}`}>重试使用的 Profile（留空保持不变）</label>
                  <input
                    id={`retry-profile-${job.id}`}
                    value={retryEditor.profileId}
                    disabled={jobBusy}
                    onChange={(event) => setRetryEditor((current) => current?.jobId === job.id ? { ...current, profileId: event.target.value } : current)}
                  />
                  {job.type === "generate_article" && (
                    <>
                      <label htmlFor={`retry-prompt-${job.id}`}>重试使用的生成提示词（留空保持不变）</label>
                      <textarea
                        id={`retry-prompt-${job.id}`}
                        rows={5}
                        value={retryEditor.prompt}
                        disabled={jobBusy}
                        onChange={(event) => setRetryEditor((current) => current?.jobId === job.id ? { ...current, prompt: event.target.value } : current)}
                      />
                    </>
                  )}
                  <div className="actions">
                    <button type="button" disabled={jobBusy} aria-busy={pendingKey("adjusted-retry")} onClick={() => void submitAdjustedRetry(job)}>{pendingKey("adjusted-retry") ? "提交中…" : "提交重试"}</button>
                    <button type="button" className="secondary" disabled={jobBusy} onClick={() => setRetryEditor(null)}>取消</button>
                  </div>
                </div>
              )}
              {isExpanded && <pre className="logs" id={logsId} tabIndex={0} aria-label={`任务「${title}」运行日志`}>{(logs[job.id] ?? []).map((l) => `[${l.createdAt}] ${l.level}: ${l.message}`).join("\n") || "暂无日志"}</pre>}
            </article>
          );
        })}</div>
      )}
    </>
  );
}
