"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { Job, JobLog } from "../../lib/store/types";

function parseJobData(json: string | null): { title?: unknown; slug?: unknown; prompt?: unknown } | null {
  try { return JSON.parse(json ?? "null"); } catch { return null; }
}

export function QueueView({ articleTitles }: { articleTitles: Record<string, string> }) {
  const local = process.env.NEXT_PUBLIC_LOCAL_SERVICE === "1";
  const [jobs, setJobs] = useState<Job[]>([]);
  const [logs, setLogs] = useState<Record<string, JobLog[]>>({});
  const [expanded, setExpanded] = useState<string | null>(null);

  const load = useCallback(async () => {
    const response = await fetch("/api/jobs/");
    if (response.ok) setJobs((await response.json()).jobs);
  }, []);

  useEffect(() => {
    if (!local) return;
    void load();
    const timer = setInterval(() => void load(), 3000);
    return () => clearInterval(timer);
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

  if (!local) return <p>任务队列只在本地工作台模式可用；静态导出版本为只读。</p>;

  const action = async (job: Job, action: string) => {
    await fetch(`/api/jobs/${encodeURIComponent(job.id)}/`, {
      method: "POST", headers: { "content-type": "application/json", "x-knowledge-sea-mutation": "1" }, body: JSON.stringify({ action }),
    });
    await load();
  };
  const adjustedRetry = async (job: Job) => {
    const body: { action: "retry"; profileId?: string; prompt?: string } = { action: "retry" };
    const profileId = window.prompt("重试使用的 Profile（留空保持不变）", job.profileId);
    if (profileId === null) return;
    if (profileId.trim() && profileId.trim() !== job.profileId) body.profileId = profileId.trim();
    if (job.type === "generate_article") {
      const currentPrompt = String(parseJobData(job.payloadJson)?.prompt ?? "");
      const prompt = window.prompt("重试使用的生成提示词（留空保持不变）", currentPrompt);
      if (prompt === null) return;
      if (prompt.trim() && prompt !== currentPrompt) body.prompt = prompt;
    }
    const response = await fetch(`/api/jobs/${encodeURIComponent(job.id)}/`, {
      method: "POST", headers: { "content-type": "application/json", "x-knowledge-sea-mutation": "1" }, body: JSON.stringify(body),
    });
    if (!response.ok) alert((await response.json()).error ?? "重试失败");
    await load();
  };

  return jobs.length === 0 ? <p className="hint">暂无任务。</p> : (
    <div className="list">{jobs.map((job) => {
      const result = job.status === "done" ? parseJobData(job.resultJson) : null;
      const slug = typeof result?.slug === "string" ? result.slug : "";
      const requestedTitle = parseJobData(job.payloadJson)?.title;
      const publishedTitle = Object.hasOwn(articleTitles, slug) ? articleTitles[slug] : result?.title;
      const title = job.type === "generate_article"
        ? (typeof publishedTitle === "string" && publishedTitle.trim()) || (typeof requestedTitle === "string" && requestedTitle.trim()) || "生成文章"
        : job.type;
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
          {job.error && <p className="error">{job.error}</p>}
          <div className="actions">
            {(job.status === "queued" || job.status === "running") && <button type="button" className="secondary" onClick={() => void action(job, "cancel")}>取消</button>}
            {(job.status === "failed" || job.status === "cancelled") && <><button type="button" onClick={() => void action(job, "retry")}>重试</button><button type="button" className="secondary" onClick={() => void adjustedRetry(job)}>调整后重试</button></>}
            {slug && <Link href={`/articles/${slug}/`}>阅读成果</Link>}
            {job.status === "queued" && <><button type="button" className="secondary" onClick={() => void action(job, "up")}>上调</button><button type="button" className="secondary" onClick={() => void action(job, "down")}>下调</button></>}
            <button type="button" className="secondary" aria-expanded={expanded === job.id} onClick={() => setExpanded(expanded === job.id ? null : job.id)}>{expanded === job.id ? "收起日志" : "运行日志"}</button>
          </div>
          {expanded === job.id && <pre className="logs">{(logs[job.id] ?? []).map((l) => `[${l.createdAt}] ${l.level}: ${l.message}`).join("\n") || "暂无日志"}</pre>}
        </article>
      );
    })}</div>
  );
}
