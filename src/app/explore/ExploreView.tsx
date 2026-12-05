"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { HarnessProfile } from "../../lib/harness/types";
import type { Job, Topic } from "../../lib/store/types";

type Term = { id: string; label: string };

export function ExploreView() {
  const local = process.env.NEXT_PUBLIC_LOCAL_SERVICE === "1";
  const [profiles, setProfiles] = useState<HarnessProfile[]>([]);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [topicsTerms, setTopicsTerms] = useState<Term[]>([]);
  const [tagsTerms, setTagsTerms] = useState<Term[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const [topicsResponse, profilesResponse, taxonomyResponse] = await Promise.all([fetch("/api/topics/"), fetch("/api/profiles/"), fetch("/api/taxonomy/")]);
    if (topicsResponse.ok) {
      const data = await topicsResponse.json();
      setTopics(data.topics); setJobs(data.jobs);
    }
    if (profilesResponse.ok) setProfiles((await profilesResponse.json()).profiles);
    if (taxonomyResponse.ok) {
      const taxonomy = await taxonomyResponse.json();
      setTopicsTerms(taxonomy.topics); setTagsTerms(taxonomy.tags);
    }
  }, []);

  useEffect(() => {
    if (!local) return;
    void load();
    const timer = setInterval(() => void load(), 4000);
    return () => clearInterval(timer);
  }, [load, local]);

  if (!local) return <p>探索功能只在本地工作台模式可用；静态导出版本为只读。</p>;

  const submit = async (form: HTMLFormElement) => {
    const data = new FormData(form);
    setBusy(true); setError("");
    try {
      const response = await fetch("/api/topics/", {
        method: "POST", headers: { "content-type": "application/json", "x-knowledge-sea-mutation": "1" },
        body: JSON.stringify({
          title: String(data.get("title") ?? ""), prompt: String(data.get("prompt") ?? ""),
          repos: String(data.get("repos") ?? "").split(/\s+/).map((x) => x.trim()).filter(Boolean),
          profileId: String(data.get("profileId") ?? "deep-research-default"),
          suggestedTopics: data.getAll("suggestedTopics").map(String), suggestedTags: data.getAll("suggestedTags").map(String),
          enqueue: data.get("enqueue") === "on",
        }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "创建失败");
      form.reset(); await load();
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };

  return (
    <>
      <form className="panel" onSubmit={(e) => { e.preventDefault(); void submit(e.currentTarget); }}>
        <label>研究主题<input name="title" required maxLength={160} placeholder="例如：MCP 在本地知识工作台中的应用" /></label>
        <label>研究要求<textarea name="prompt" required rows={6} placeholder="要回答什么问题？关注哪些角度？希望产出什么结论？" /></label>
        <label>关联 GitHub 仓库（每行一个，最多 5 个）<textarea name="repos" rows={3} placeholder="https://github.com/owner/repo" /></label>
        <label>Harness Profile<select name="profileId" defaultValue="deep-research-default">{profiles.map((p) => <option key={p.id} value={p.id}>{p.id} · {p.model}</option>)}</select></label>
        <fieldset><legend>建议主题分类</legend>{topicsTerms.map((t) => <label className="check" key={t.id}><input type="checkbox" name="suggestedTopics" value={t.id} />{t.label}</label>)}</fieldset>
        <fieldset><legend>建议标签</legend>{tagsTerms.map((t) => <label className="check" key={t.id}><input type="checkbox" name="suggestedTags" value={t.id} />{t.label}</label>)}</fieldset>
        <label className="check"><input type="checkbox" name="enqueue" defaultChecked />立即加入生成队列（不选则保存到 backlog）</label>
        <button type="submit" disabled={busy}>{busy ? "创建中…" : "创建深度研究任务"}</button>
        {error && <p className="error">{error}</p>}
      </form>
      <section>
        <h2>主题池</h2>
        {topics.length === 0 ? <p className="hint">还没有研究主题。</p> : <div className="list">{topics.map((topic) => {
          const job = jobs.find((j) => j.id === topic.latestJobId);
          return <article className="card" key={topic.id}>
            <h3>{topic.title}</h3>
            <p>{topic.prompt}</p>
            <div className="meta">
              <span className={`status-badge ${topic.status}`}>{topic.status}</span>
              {job && <Link href={`/queue/?job=${job.id}`}>任务 {job.status}</Link>}
              {topic.resultSlug && <Link href={`/articles/${topic.resultSlug}/`}>阅读成果</Link>}
              {topic.status === "backlog" && <button type="button" className="secondary" onClick={async () => { await fetch(`/api/topics/${topic.id}/enqueue/`, { method: "POST", headers: { "x-knowledge-sea-mutation": "1" } }); await load(); }}>加入队列</button>}
            </div>
          </article>;
        })}</div>}
      </section>
    </>
  );
}
