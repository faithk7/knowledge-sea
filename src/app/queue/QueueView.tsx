"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { Job, JobLog } from "../../lib/store/types";

function parseJobData(json: string | null): Record<string, unknown> | null {
  try { return JSON.parse(json ?? "null"); } catch { return null; }
}

type JobAction = "cancel" | "retry" | "up" | "down";

export const QUEUE_UPDATED_EVENT = "knowledge-sea:queue-updated";

const actionMessages: Record<JobAction, string> = {
  cancel: "任务已取消",
  retry: "任务已重新排队",
  up: "任务优先级已上调",
  down: "任务优先级已下调",
};

export function QueueView({ articleTitles }: { articleTitles: Record<string, string> }) {
  const local = process.env.NEXT_PUBLIC_LOCAL_SERVICE === "1";
  const [jobs, setJobs] = useState<Job[]>([]);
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
      if (response.ok) setJobs((await response.json()).jobs);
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

  useEffect(() => {
    if (!expanded && !confirmDelete) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      if (confirmDelete) return cancelDelete();
      const trigger = document.getElementById(`job-log-toggle-${expanded}`);
      setExpanded(null);
      trigger?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [expanded, confirmDelete, cancelDelete]);

  if (!local) return <p>任务队列只在本地工作台模式可用；静态导出版本为只读。</p>;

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
      <h2 className="sr-only">任务列表</h2>
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">{status}</p>
      {error && <p className="error" role="alert">{error}</p>}
      {!loaded ? <p className="hint" role="status" aria-live="polite">加载中…</p> : jobs.length === 0 ? <p className="hint">暂无任务。</p> : (
        <div className="list">{jobs.map((job) => {
          const result = job.status === "done" ? parseJobData(job.resultJson) : null;
          const payloadData = parseJobData(job.payloadJson);
          const payloadSlug = typeof payloadData?.slug === "string" ? payloadData.slug : "";
          const slug = (typeof result?.slug === "string" ? result.slug : "") || (job.type === "publish_baidu_ku" ? payloadSlug : "");
          const payloadTitle = typeof payloadData?.title === "string" ? payloadData.title.trim() : "";
          const resultTitle = typeof result?.title === "string" ? result.title.trim() : "";
          const publishedTitle = (Object.hasOwn(articleTitles, slug) ? articleTitles[slug] : "") || resultTitle;
          const rewriteSlug = payloadSlug;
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
              <h3>{title}</h3>
              <div className="meta">
                <span className={`status-badge ${job.status}`}>{job.status}</span>
                <span>{job.profileId}</span><span>优先级 {job.priority}</span><span>尝试 {job.attempts}/{job.maxAttempts}</span>
                <time>创建 {new Date(job.createdAt).toLocaleString()}</time>
                {job.startedAt ? <time>开始 {new Date(job.startedAt).toLocaleString()}</time> : null}
                {job.finishedAt ? <time>结束 {new Date(job.finishedAt).toLocaleString()}</time> : null}
              </div>
              {job.error && <p className="error" role="alert">{job.error}</p>}
              {job.type === "publish_baidu_ku" && job.status === "done" && (kuDocUrl || kuDocId) && (
                <p className="hint">
                  Ku 文档：{kuDocLink ? <a href={kuDocLink} target="_blank" rel="noreferrer">{kuDocUrl}</a> : (kuDocUrl || "链接缺失")}
                  {kuDocId ? ` · docId：${kuDocId}` : ""}
                </p>
              )}
              <div className="actions">
                {(job.status === "queued" || job.status === "running") && <button type="button" className="secondary" disabled={jobBusy} aria-busy={pendingKey("cancel")} onClick={() => void action(job, "cancel")}>{pendingKey("cancel") ? "处理中…" : "取消"}</button>}
                {(job.status === "failed" || job.status === "cancelled") && <><button type="button" disabled={jobBusy} aria-busy={pendingKey("retry")} onClick={() => void action(job, "retry")}>{pendingKey("retry") ? "处理中…" : "重试"}</button><button type="button" className="secondary" disabled={jobBusy} aria-busy={pendingKey("adjusted-retry")} aria-expanded={retryEditor?.jobId === job.id} aria-controls={`retry-editor-${job.id}`} onClick={() => openAdjustedRetry(job)}>{pendingKey("adjusted-retry") ? "处理中…" : "调整后重试"}</button></>}
                {kuDocLink && <a href={kuDocLink} target="_blank" rel="noreferrer">查看如流文档 ↗</a>}
                {slug && <Link href={`/articles/${slug}/`}>{job.type === "publish_baidu_ku" ? "阅读原文" : "阅读成果"}</Link>}
                {job.status === "queued" && <><button type="button" className="secondary" disabled={jobBusy} aria-busy={pendingKey("up")} onClick={() => void action(job, "up")}>{pendingKey("up") ? "处理中…" : "上调"}</button><button type="button" className="secondary" disabled={jobBusy} aria-busy={pendingKey("down")} onClick={() => void action(job, "down")}>{pendingKey("down") ? "处理中…" : "下调"}</button></>}
                <button type="button" className="secondary" id={toggleId} aria-expanded={isExpanded} aria-controls={logsId} onClick={() => setExpanded(isExpanded ? null : job.id)}>{isExpanded ? "收起日志" : "运行日志"}</button>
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
