"use client";

import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { composeNotesMarkdown } from "../lib/export/notes-markdown";
import type { DetectedKuEnvironment, ExportNote, KuPreflightResult, PublishSettings, PublishTargetRecord, WeChatExportResult, WeChatPrepareResult, XArticleExportResult, XArticleMediaAsset } from "../lib/export/types";
import { copyWeChatHtml, downloadWeChatHtml, exportWeChatMp, getWeChatMermaidBlocks, rasterizeMermaidDiagrams } from "../lib/export/wechat-mp";
import { copyImageDataUri, copyText, copyXArticleHtml, downloadMediaAsset, downloadXArticleHtml, exportXArticle } from "../lib/export/x-article";
import type { Job, JobLog, Note, NoteReply } from "../lib/store/types";

type Target = "wechat-mp" | "x-article" | "baidu-ku";
type NoteMode = "all" | "unresolved" | "individual";
type LocalExportStatus = "idle" | "loading" | "rasterizing" | "ready" | "error";

type ExportPublishDrawerProps = {
  open: boolean;
  onClose: () => void;
  slug: string;
  articleTitle: string;
  notes: Note[];
  replies: NoteReply[];
  local: boolean;
};

const colors = {
  fg: "var(--fg)",
  muted: "var(--muted)",
  line: "var(--line)",
  lineStrong: "var(--line-strong)",
  surface: "var(--surface)",
  surfaceSoft: "var(--surface-soft)",
  accent: "var(--accent)",
  accentSoft: "var(--accent-soft)",
  danger: "var(--danger-fg)",
  success: "var(--success-fg)",
};

const panelStyle: CSSProperties = {
  width: "min(680px, 100vw)",
  height: "100%",
  overflowY: "auto",
  padding: "1.1rem 1.25rem 2rem",
  color: colors.fg,
  background: colors.surface,
  borderLeft: `1px solid ${colors.line}`,
  boxShadow: "var(--shadow-overlay)",
};

const sectionStyle: CSSProperties = {
  marginTop: "1rem",
  padding: "1rem",
  background: colors.surfaceSoft,
  border: `1px solid ${colors.line}`,
  borderRadius: 12,
};

const inputStyle: CSSProperties = {
  width: "100%",
  minHeight: "2.35rem",
  marginTop: ".28rem",
  padding: ".45rem .65rem",
  color: colors.fg,
  background: colors.surface,
  border: `1px solid ${colors.lineStrong}`,
  borderRadius: 9,
};

const smallButtonStyle: CSSProperties = {
  minHeight: "2.1rem",
  padding: ".32rem .68rem",
  borderRadius: 8,
  fontSize: ".88rem",
};

const secondaryButtonStyle: CSSProperties = {
  ...smallButtonStyle,
  color: colors.fg,
  background: colors.surface,
  border: `1px solid ${colors.line}`,
  boxShadow: "none",
};

function mutationHeaders() {
  return { "content-type": "application/json", "x-knowledge-sea-mutation": "1" };
}

async function apiJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const data = await response.json().catch(() => null) as { error?: unknown } | null;
  if (!response.ok) throw new Error(typeof data?.error === "string" ? data.error : `请求失败（${response.status}）`);
  return data as T;
}

function normalizePrepareResult(data: unknown): WeChatPrepareResult {
  const value = data as Partial<WeChatPrepareResult> & Partial<{ markdown: string; title: string; slug: string; mermaidBlocks: WeChatPrepareResult["mermaidBlocks"] }>;
  if (value.document?.markdown) return value as WeChatPrepareResult;
  if (value.markdown && value.title && value.slug) {
    return {
      document: { slug: value.slug, title: value.title, markdown: value.markdown, assets: (value as { assets?: Record<string, string> }).assets },
      mermaidBlocks: value.mermaidBlocks ?? [],
    };
  }
  throw new Error("导出准备接口返回格式不完整");
}

function extractDocId(input: string): string {
  const trimmed = input.trim();
  const queryMatch = /(?:docId|docGuid)=([^&#]+)/.exec(trimmed);
  if (queryMatch?.[1]) return decodeURIComponent(queryMatch[1]);
  const pathMatch = /\/knowledge\/([^?#]+)/.exec(trimmed);
  if (pathMatch?.[1]) {
    const segments = pathMatch[1].split("/").filter(Boolean);
    // Ku URL format: /knowledge/{space}/{group}/{repoId}/{docId} (4 segments) or /knowledge/{docId}
    if (segments.length >= 4) return decodeURIComponent(segments[3]!);
    if (segments.length === 1) return decodeURIComponent(segments[0]!);
  }
  return trimmed;
}

function extractRepoId(input: string): string {
  const trimmed = input.trim();
  const pathMatch = /\/knowledge\/([^?#]+)/.exec(trimmed);
  if (pathMatch?.[1]) {
    const segments = pathMatch[1].split("/").filter(Boolean);
    if (segments.length >= 3) return decodeURIComponent(segments[2]!);
  }
  return trimmed;
}

function parseJobJson(json: string | null | undefined): Record<string, unknown> | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as unknown;
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function parseJobResult(job: Job | null): Record<string, unknown> | null {
  return parseJobJson(job?.resultJson);
}

function parseJobPayload(job: Job | null): Record<string, unknown> | null {
  return parseJobJson(job?.payloadJson);
}

function isHttpUrl(value: unknown): value is string {
  return typeof value === "string" && /^https?:\/\//i.test(value.trim());
}

function isTerminal(job: Job | null): boolean {
  return job?.status === "done" || job?.status === "failed" || job?.status === "cancelled";
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function findingsList(items: Array<{ line?: number; message: string; excerpt?: string }>) {
  if (items.length === 0) return null;
  return (
    <ul style={{ margin: ".35rem 0 0 1.1rem", padding: 0 }}>
      {items.map((item, index) => (
        <li key={`${item.line ?? "x"}-${index}`} style={{ margin: ".25rem 0" }}>
          {item.line ? `第 ${item.line} 行：` : ""}{item.message}{item.excerpt ? <code>{item.excerpt}</code> : null}
        </li>
      ))}
    </ul>
  );
}

export function ExportPublishDrawer({ open, onClose, slug, articleTitle, notes, replies, local }: ExportPublishDrawerProps) {
  const [target, setTarget] = useState<Target>("wechat-mp");
  const [includeNotes, setIncludeNotes] = useState(false);
  const [noteMode, setNoteMode] = useState<NoteMode>("all");
  const [selectedNoteIds, setSelectedNoteIds] = useState<Set<string>>(() => new Set(notes.map((note) => note.id)));
  const [includeReplies, setIncludeReplies] = useState(true);

  const [wechatStatus, setWechatStatus] = useState<LocalExportStatus>("idle");
  const [wechatResult, setWechatResult] = useState<WeChatExportResult | null>(null);
  const [wechatError, setWechatError] = useState("");
  const [wechatNotesFingerprint, setWechatNotesFingerprint] = useState("");
  const [copyMessage, setCopyMessage] = useState("");

  const [xStatus, setXStatus] = useState<LocalExportStatus>("idle");
  const [xResult, setXResult] = useState<XArticleExportResult | null>(null);
  const [xError, setXError] = useState("");
  const [xNotesFingerprint, setXNotesFingerprint] = useState("");
  const [xMessage, setXMessage] = useState("");

  const [kuMode, setKuMode] = useState<"update" | "create">("update");
  const [docInput, setDocInput] = useState("");
  const [kuTitle, setKuTitle] = useState(articleTitle);
  const [repoId, setRepoId] = useState("");
  const [parentDocId, setParentDocId] = useState("");
  const [username, setUsername] = useState("");
  const [detectedKu, setDetectedKu] = useState<DetectedKuEnvironment | null>(null);
  const [savedTarget, setSavedTarget] = useState<PublishTargetRecord | null>(null);
  const [preflight, setPreflight] = useState<KuPreflightResult | null>(null);
  const [preflightBusy, setPreflightBusy] = useState(false);
  const [preflightError, setPreflightError] = useState("");
  const [confirmDiagramOverwrite, setConfirmDiagramOverwrite] = useState(false);
  const [publishError, setPublishError] = useState("");
  const [publishMessage, setPublishMessage] = useState("");
  const [jobId, setJobId] = useState("");
  const [job, setJob] = useState<Job | null>(null);
  const [jobLogs, setJobLogs] = useState<JobLog[]>([]);
  const [publishBusy, setPublishBusy] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const syncedKuJobRef = useRef("");

  const selectedNotes = useMemo<ExportNote[]>(() => {
    if (!includeNotes) return [];
    const filtered = notes.filter((note) => {
      if (noteMode === "unresolved") return note.status !== "resolved";
      if (noteMode === "individual") return selectedNoteIds.has(note.id);
      return true;
    });
    return filtered.map((note) => ({
      id: note.id,
      kind: note.kind,
      status: note.status,
      body: note.body,
      quoteExact: note.quoteExact,
      quoteRaw: note.quoteRaw,
      snippetLanguage: note.snippetLanguage,
      createdAt: note.createdAt,
      replies: includeReplies
        ? replies.filter((reply) => reply.noteId === note.id).map((reply) => ({
          id: reply.id,
          author: reply.author,
          body: reply.body,
          createdAt: reply.createdAt,
        }))
        : [],
    }));
  }, [includeNotes, includeReplies, noteMode, notes, replies, selectedNoteIds]);
  const notesFingerprint = useMemo(() => JSON.stringify(selectedNotes), [selectedNotes]);

  const prepareWeChatRef = useRef<() => Promise<void>>(async () => {});
  prepareWeChatRef.current = async () => {
    if (!local || wechatStatus === "loading" || wechatStatus === "rasterizing") return;
    setWechatStatus("loading");
    setWechatResult(null);
    setWechatError("");
    setCopyMessage("");
    try {
      const data = normalizePrepareResult(await apiJson<unknown>(`/api/articles/${encodeURIComponent(slug)}/export/wechat-mp/prepare/`, {
        method: "POST",
        headers: mutationHeaders(),
        body: JSON.stringify({ slug }),
      }));
      const markdown = composeNotesMarkdown(data.document.markdown, selectedNotes, { includeReplies });
      const document = { ...data.document, markdown, notes: selectedNotes };
      const blocks = data.mermaidBlocks.length > 0 ? data.mermaidBlocks : getWeChatMermaidBlocks(markdown);
      let diagrams: Record<number, string> = {};
      if (blocks.length > 0) {
        setWechatStatus("rasterizing");
        diagrams = await rasterizeMermaidDiagrams(blocks);
      }
      const result = await exportWeChatMp(document, { mermaidDiagrams: diagrams });
      setWechatResult(result);
      setWechatNotesFingerprint(notesFingerprint);
      setWechatStatus("ready");
    } catch (error) {
      setWechatError(error instanceof Error ? error.message : "微信导出准备失败");
      setWechatStatus("error");
    }
  };

  const prepareXArticleRef = useRef<() => Promise<void>>(async () => {});
  prepareXArticleRef.current = async () => {
    if (!local || xStatus === "loading" || xStatus === "rasterizing") return;
    setXStatus("loading");
    setXResult(null);
    setXError("");
    setXMessage("");
    try {
      const data = normalizePrepareResult(await apiJson<unknown>(`/api/articles/${encodeURIComponent(slug)}/export/x-article/prepare/`, {
        method: "POST",
        headers: mutationHeaders(),
        body: JSON.stringify({ slug }),
      }));
      const markdown = composeNotesMarkdown(data.document.markdown, selectedNotes, { includeReplies });
      const document = { ...data.document, markdown, notes: selectedNotes };
      const blocks = data.mermaidBlocks.length > 0 ? data.mermaidBlocks : getWeChatMermaidBlocks(markdown);
      let diagrams: Record<number, string> = {};
      if (blocks.length > 0) {
        setXStatus("rasterizing");
        diagrams = await rasterizeMermaidDiagrams(blocks);
      }
      const result = await exportXArticle(document, { mermaidDiagrams: diagrams });
      setXResult(result);
      setXNotesFingerprint(notesFingerprint);
      setXStatus("ready");
    } catch (error) {
      setXError(error instanceof Error ? error.message : "X Articles 导出准备失败");
      setXStatus("error");
    }
  };

  useEffect(() => {
    if (!open) return;
    dialogRef.current?.showModal();
    closeRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (open && target === "wechat-mp" && wechatStatus === "idle") void prepareWeChatRef.current();
  }, [open, target, wechatStatus]);

  useEffect(() => {
    if (open && target === "x-article" && xStatus === "idle") void prepareXArticleRef.current();
  }, [open, target, xStatus]);

  useEffect(() => {
    if (!open || !local) return;
    let cancelled = false;
    void apiJson<{ targets?: PublishTargetRecord[]; target?: PublishTargetRecord } | PublishTargetRecord[]>(`/api/articles/${encodeURIComponent(slug)}/publish-targets/`)
      .then((data) => {
        if (cancelled) return;
        const targetList = Array.isArray(data) ? data : data.targets;
        const record = (Array.isArray(data) ? undefined : data.target) ?? targetList?.find((item) => item.target === "baidu-ku") ?? null;
        setSavedTarget(record);
        if (record) {
          setKuMode("update");
          setDocInput(record.remoteUrl || record.remoteId);
          setRepoId(record.repoId ?? "");
          setParentDocId(record.parentDocId ?? "");
        }
      })
      .catch(() => {});
    void apiJson<{ settings?: PublishSettings; detected?: DetectedKuEnvironment }>("/api/publish-settings/")
      .then((data) => {
        if (cancelled) return;
        const settings = data.settings ?? data as PublishSettings;
        const detected = data.detected ?? null;
        setDetectedKu(detected);
        const resolvedUser = (typeof settings.uuapUsername === "string" && settings.uuapUsername.trim())
          ? settings.uuapUsername.trim()
          : (typeof detected?.uuapUsername === "string" ? detected.uuapUsername.trim() : "");
        if (resolvedUser) setUsername((current) => current || resolvedUser);
        if (typeof settings.kuRepoId === "string" && settings.kuRepoId.trim()) {
          setRepoId((current) => current || settings.kuRepoId as string);
        }
        if (typeof settings.kuParentDocId === "string" && settings.kuParentDocId.trim()) {
          setParentDocId((current) => current || settings.kuParentDocId as string);
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [open, local, slug]);

  const jobTerminal = isTerminal(job);

  useEffect(() => {
    if (!open || !jobId || jobTerminal) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const data = await apiJson<{ job: Job; logs: JobLog[] }>(`/api/jobs/${encodeURIComponent(jobId)}/`);
        if (cancelled) return;
        setJob(data.job);
        setJobLogs(data.logs);
        if (!isTerminal(data.job)) timer = setTimeout(() => void poll(), 2000);
      } catch (error) {
        if (!cancelled) setPublishError(error instanceof Error ? error.message : "任务状态读取失败");
      }
    };
    void poll();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [open, jobId, jobTerminal]);

  useEffect(() => {
    if (!open || job?.status !== "done" || syncedKuJobRef.current === job.id) return;
    const result = parseJobResult(job);
    const remoteId = typeof result?.docId === "string" ? result.docId.trim() : "";
    if (!remoteId) return;
    syncedKuJobRef.current = job.id;
    const remoteUrl = isHttpUrl(result?.docUrl) ? result.docUrl.trim() : null;
    const now = new Date().toISOString();
    setSavedTarget((current) => ({
      slug,
      target: "baidu-ku",
      remoteId,
      remoteUrl: remoteUrl ?? current?.remoteUrl ?? null,
      repoId: repoId.trim() ? extractRepoId(repoId) : current?.repoId ?? null,
      parentDocId: parentDocId.trim() ? extractDocId(parentDocId) : current?.parentDocId ?? null,
      lastJobId: job.id,
      lastPayloadHash: typeof result?.payloadHash === "string" ? result.payloadHash : current?.lastPayloadHash ?? null,
      lastVerifiedAt: now,
      createdAt: current?.createdAt ?? now,
      updatedAt: now,
    }));
    setKuMode("update");
    setDocInput(remoteUrl ?? remoteId);
    const payload = parseJobPayload(job);
    const mode = typeof result?.mode === "string" ? result.mode : typeof payload?.mode === "string" ? payload.mode : "";
    setPublishMessage(mode === "update" ? "已重新发布到如流知识库" : "已发布到如流知识库");
  }, [open, job, slug, repoId, parentDocId]);

  if (!open) return null;

  const toggleNote = (id: string) => {
    setSelectedNoteIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const copyWeChat = async () => {
    if (!wechatResult) return;
    setCopyMessage("");
    const copied = await copyWeChatHtml(wechatResult.html, wechatResult.plainText);
    setCopyMessage(copied === "html" ? "已复制富文本 HTML" : copied === "text" ? "浏览器不支持富文本复制，已复制纯文本" : "复制失败，请使用下载 HTML");
  };

  const copyXTitle = async () => {
    if (!xResult) return;
    setXMessage(await copyText(xResult.title) ? "已复制标题" : "标题复制失败");
  };

  const copyXBody = async () => {
    if (!xResult) return;
    setXMessage("");
    const copied = await copyXArticleHtml(xResult.clipboardHtml, xResult.plainText);
    setXMessage(copied === "html" ? "已复制正文富文本；请在 X 中按占位符逐张插入图片" : copied === "text" ? "浏览器不支持富文本复制，已复制纯文本" : "复制失败，请使用下载 HTML");
  };

  const copyXAsset = async (asset: XArticleMediaAsset) => {
    setXMessage("");
    setXMessage(await copyImageDataUri(asset.dataUri) ? `已复制 ${asset.filename}` : `复制 ${asset.filename} 失败，请下载后手动上传`);
  };

  const effectiveUsername = username.trim() || detectedKu?.uuapUsername?.trim() || "";

  const saveSettings = async () => {
    const settings: PublishSettings = {
      ...(effectiveUsername ? { uuapUsername: effectiveUsername } : {}),
      ...(repoId.trim() ? { kuRepoId: extractRepoId(repoId) } : {}),
      ...(parentDocId.trim() ? { kuParentDocId: extractDocId(parentDocId) } : {}),
    };
    if (Object.keys(settings).length === 0) return;
    await apiJson("/api/publish-settings/", {
      method: "PUT",
      headers: mutationHeaders(),
      body: JSON.stringify({ settings }),
    });
  };

  const kuPayload = () => ({
    mode: kuMode,
    docId: kuMode === "update" ? extractDocId(docInput) : undefined,
    title: kuMode === "create" ? kuTitle.trim() : undefined,
    repoId: repoId.trim() ? extractRepoId(repoId) : undefined,
    parentDocId: parentDocId.trim() ? extractDocId(parentDocId) : undefined,
    username: effectiveUsername || undefined,
    notes: selectedNotes,
  });

  const runPreflight = async () => {
    setPreflightBusy(true);
    setPreflightError("");
    setPublishError("");
    setPublishMessage("");
    setConfirmDiagramOverwrite(false);
    try {
      if (kuMode === "update" && !extractDocId(docInput)) throw new Error("请填写 Ku 文档 URL 或 docId");
      if (kuMode === "create" && !kuTitle.trim()) throw new Error("请填写新文档标题");
      await saveSettings().catch(() => {});
      const result = await apiJson<KuPreflightResult>(`/api/articles/${encodeURIComponent(slug)}/publish/baidu-ku/preflight/`, {
        method: "POST",
        headers: mutationHeaders(),
        body: JSON.stringify(kuPayload()),
      });
      setPreflight(result);
    } catch (error) {
      setPreflight(null);
      setPreflightError(error instanceof Error ? error.message : "Ku 预检查失败");
    } finally {
      setPreflightBusy(false);
    }
  };

  const startPublish = async () => {
    if (!preflight) return;
    setPublishBusy(true);
    setPublishError("");
    setPublishMessage("");
    try {
      const data = await apiJson<{ job?: Job; jobId?: string; id?: string }>(`/api/articles/${encodeURIComponent(slug)}/publish/baidu-ku/`, {
        method: "POST",
        headers: mutationHeaders(),
        body: JSON.stringify({ ...kuPayload(), confirmDiagramOverwrite }),
      });
      const nextJobId = data.job?.id ?? data.jobId ?? data.id;
      if (!nextJobId) throw new Error("发布接口没有返回任务 ID");
      setJobId("");
      setJob(null);
      setJobLogs([]);
      setJobId(nextJobId);
      setJob(data.job ?? null);
      setPublishMessage("发布任务已加入队列");
    } catch (error) {
      setPublishError(error instanceof Error ? error.message : "发布任务排队失败");
    } finally {
      setPublishBusy(false);
    }
  };

  const cancelJob = async () => {
    if (!jobId) return;
    try {
      await apiJson(`/api/jobs/${encodeURIComponent(jobId)}/`, {
        method: "POST",
        headers: mutationHeaders(),
        body: JSON.stringify({ action: "cancel" }),
      });
      setPublishMessage("已请求取消任务");
    } catch (error) {
      setPublishError(error instanceof Error ? error.message : "取消任务失败");
    }
  };

  const auditErrorCount = wechatResult?.audit.issues.filter((issue) => issue.severity === "error").length ?? 0;
  const wechatStale = Boolean(wechatResult && wechatNotesFingerprint !== notesFingerprint);
  const xAuditErrorCount = xResult?.audit.issues.filter((issue) => issue.severity === "error").length ?? 0;
  const xStale = Boolean(xResult && xNotesFingerprint !== notesFingerprint);
  const hasDiagramHardBlock = Boolean(preflight?.hardBlock) || (preflight?.diagramCount ?? 0) > 0;
  const jobResult = parseJobResult(job);
  const verifiedCounts = (jobResult?.verifiedCounts ?? jobResult?.counts ?? jobResult?.verification) as Record<string, unknown> | undefined;
  const fixesApplied = Array.isArray(jobResult?.fixesApplied) ? jobResult.fixesApplied.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : [];
  const docUrl = typeof jobResult?.docUrl === "string" ? jobResult.docUrl : typeof jobResult?.url === "string" ? jobResult.url : savedTarget?.remoteUrl;
  const docUrlLink = isHttpUrl(docUrl) ? docUrl.trim() : "";
  const jobPayload = parseJobPayload(job);
  const completedKuMode = typeof jobResult?.mode === "string" ? jobResult.mode : typeof jobPayload?.mode === "string" ? jobPayload.mode : kuMode;
  const completedKuLabel = completedKuMode === "update" ? "已重新发布到如流知识库" : "已发布到如流知识库";
  const kuCanAttempt = Boolean(preflight?.canPublish || (hasDiagramHardBlock && preflight?.ok));

  return (
    <dialog ref={dialogRef} className="export-overlay" role="dialog" aria-label={`导出或发布文章：${articleTitle}`}
      onCancel={onClose}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
      onKeyDown={(event) => {
        if (
          event.key !== "Escape" ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          event.nativeEvent.keyCode === 229 ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey ||
          event.shiftKey
        ) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}>
      <section style={panelStyle}>
        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: "1rem" }}>
          <div>
            <h2 style={{ margin: 0, fontSize: "1.35rem" }}>导出与发布</h2>
            <p className="hint" style={{ margin: ".3rem 0 0" }}>{articleTitle}</p>
          </div>
          <button ref={closeRef} type="button" style={secondaryButtonStyle} onClick={onClose}>关闭</button>
        </div>

        {!local ? (
          <p style={sectionStyle}>导出与发布只在本地工作台模式可用。</p>
        ) : (
          <>
            <div role="tablist" aria-label="导出目标" style={{ display: "flex", gap: ".5rem", marginTop: "1rem" }}>
              {(["wechat-mp", "x-article", "baidu-ku"] as const).map((item) => (
                <button
                  key={item}
                  type="button"
                  role="tab"
                  aria-selected={target === item}
                  style={{
                    ...secondaryButtonStyle,
                    color: target === item ? colors.accent : colors.muted,
                    background: target === item ? colors.accentSoft : colors.surface,
                    borderColor: target === item ? colors.accent : colors.line,
                  }}
                  onClick={() => setTarget(item)}
                >
                  {item === "wechat-mp" ? "微信公众号" : item === "x-article" ? "X Articles" : "如流知识库 (Ku)"}
                </button>
              ))}
            </div>

            <section style={sectionStyle} aria-labelledby="export-notes-title">
              <h3 id="export-notes-title" style={{ margin: 0, fontSize: "1rem" }}>文章笔记</h3>
              <label className="check" style={{ marginTop: ".55rem" }}>
                <input type="checkbox" checked={includeNotes} onChange={(event) => setIncludeNotes(event.target.checked)} />
                附带文章笔记
              </label>
              {includeNotes && (
                <div style={{ marginTop: ".45rem" }}>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: ".4rem 1rem" }}>
                    {(["all", "unresolved", "individual"] as const).map((mode) => (
                      <label className="check" key={mode}>
                        <input type="radio" name="export-note-mode" checked={noteMode === mode} onChange={() => setNoteMode(mode)} />
                        {mode === "all" ? "全部笔记" : mode === "unresolved" ? "未解决笔记" : "手动选择"}
                      </label>
                    ))}
                    <label className="check">
                      <input type="checkbox" checked={includeReplies} onChange={(event) => setIncludeReplies(event.target.checked)} />
                      包含助手回复
                    </label>
                  </div>
                  {noteMode === "individual" && (
                    <div style={{ maxHeight: 150, overflowY: "auto", marginTop: ".55rem", padding: ".5rem", background: colors.surface, border: `1px solid ${colors.line}`, borderRadius: 8 }}>
                      {notes.length === 0 ? <span className="hint">暂无笔记</span> : notes.map((note) => (
                        <label key={note.id} style={{ display: "flex", gap: ".45rem", alignItems: "flex-start", margin: ".35rem 0" }}>
                          <input type="checkbox" checked={selectedNoteIds.has(note.id)} onChange={() => toggleNote(note.id)} />
                          <span style={{ minWidth: 0 }}>{note.body.slice(0, 120) || note.id}</span>
                        </label>
                      ))}
                    </div>
                  )}
                  <p className="hint" style={{ marginBottom: 0 }}>将附带 {selectedNotes.length} 条笔记；助手回复内部 sources 默认不导出。</p>
                </div>
              )}
            </section>

            {target === "wechat-mp" && (
              <section style={sectionStyle} aria-labelledby="wechat-export-title">
                <div style={{ display: "flex", justifyContent: "space-between", gap: "1rem", alignItems: "center" }}>
                  <h3 id="wechat-export-title" style={{ margin: 0, fontSize: "1rem" }}>微信公众号 HTML</h3>
                  <button type="button" style={secondaryButtonStyle} disabled={wechatStatus === "loading" || wechatStatus === "rasterizing"} onClick={() => void prepareWeChatRef.current()}>
                    {wechatStatus === "loading" ? "准备中…" : wechatStatus === "rasterizing" ? "栅格化 Mermaid…" : "重新生成"}
                  </button>
                </div>
                {wechatError && <p className="error" role="alert">{wechatError}</p>}
                {wechatStale && <p className="hint" role="status">笔记选项已变更；请重新生成后再复制或下载。</p>}
                {wechatStatus === "loading" && <p className="hint">正在读取文章内容与本地资源…</p>}
                {wechatStatus === "rasterizing" && <p className="hint">正在通过沙盒 Mermaid 渲染器生成 2x PNG…</p>}
                {wechatResult && (
                  <>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(145px, 1fr))", gap: ".5rem", marginTop: ".8rem" }}>
                      <span className="hint">Mermaid {wechatResult.audit.mermaidCount}（失败 {wechatResult.audit.mermaidFailures}）</span>
                      <span className="hint">图片 {wechatResult.audit.imageCount} · {formatBytes(wechatResult.audit.imageBytes)}</span>
                      <span className="hint">参考链接 {wechatResult.audit.footnoteCount}</span>
                      <span className="hint">HTML {formatBytes(wechatResult.audit.payloadBytes)}</span>
                      <span className="hint">笔记 {wechatResult.audit.notesCount}</span>
                    </div>
                    <div style={{ marginTop: ".75rem", padding: ".7rem", borderRadius: 8, background: auditErrorCount ? "var(--warn-bg)" : colors.accentSoft }}>
                      <strong style={{ color: auditErrorCount ? "var(--warn-fg)" : colors.accent }}>{auditErrorCount ? `预检查发现 ${auditErrorCount} 个错误` : "预检查通过"}</strong>
                      {wechatResult.audit.issues.length > 0 && (
                        <ul style={{ margin: ".35rem 0 0 1.1rem", padding: 0 }}>
                          {wechatResult.audit.issues.map((issue, index) => <li key={`${issue.code}-${index}`}>[{issue.severity}] {issue.message}</li>)}
                        </ul>
                      )}
                    </div>
                    <div style={{ maxHeight: 360, overflowY: "auto", marginTop: ".8rem", padding: "1rem", background: "#ffffff", color: "#222", border: `1px solid ${colors.line}`, borderRadius: 10 }}>
                      <div dangerouslySetInnerHTML={{ __html: wechatResult.html }} />
                    </div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: ".6rem", marginTop: ".8rem" }}>
                      <button type="button" style={smallButtonStyle} onClick={() => void copyWeChat()}>复制到微信</button>
                      <button type="button" style={secondaryButtonStyle} onClick={() => downloadWeChatHtml(wechatResult.html, articleTitle, slug)}>下载 HTML</button>
                      {copyMessage && <span className="hint" role="status">{copyMessage}</span>}
                    </div>
                  </>
                )}
              </section>
            )}

            {target === "x-article" && (
              <section style={sectionStyle} aria-labelledby="x-article-export-title">
                <div style={{ display: "flex", justifyContent: "space-between", gap: "1rem", alignItems: "flex-start" }}>
                  <div>
                    <h3 id="x-article-export-title" style={{ margin: 0, fontSize: "1rem" }}>X Articles 导出</h3>
                    <a href="https://x.com/compose/articles" target="_blank" rel="noreferrer" style={{ fontSize: ".88rem" }}>打开 X Articles 编辑器 ↗</a>
                  </div>
                  <button type="button" style={secondaryButtonStyle} disabled={xStatus === "loading" || xStatus === "rasterizing"} onClick={() => void prepareXArticleRef.current()}>
                    {xStatus === "loading" ? "准备中…" : xStatus === "rasterizing" ? "栅格化 Mermaid…" : "重新生成"}
                  </button>
                </div>
                {xError && <p className="error" role="alert">{xError}</p>}
                {xStale && <p className="hint" role="status">笔记选项已变更；请重新生成后再复制或下载。</p>}
                {xStatus === "loading" && <p className="hint">正在读取文章内容与本地资源…</p>}
                {xStatus === "rasterizing" && <p className="hint">正在通过沙盒 Mermaid 渲染器生成 2x PNG…</p>}
                {xResult && (
                  <>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(145px, 1fr))", gap: ".5rem", marginTop: ".8rem" }}>
                      <span className="hint">Mermaid {xResult.audit.mermaidCount}（失败 {xResult.audit.mermaidFailures}）</span>
                      <span className="hint">图片 {xResult.audit.imageCount} · {formatBytes(xResult.audit.imageBytes)}</span>
                      <span className="hint">代码块 {xResult.audit.codeCount}</span>
                      <span className="hint">正文 {xResult.clipboardHtml.length} 字符 · {formatBytes(xResult.audit.payloadBytes)}</span>
                      <span className="hint">纯文本 {xResult.plainText.length} 字符 · {formatBytes(xResult.audit.plainTextBytes)}</span>
                      <span className="hint">笔记 {xResult.audit.notesCount}</span>
                    </div>
                    <div style={{ marginTop: ".75rem", padding: ".7rem", borderRadius: 8, background: xAuditErrorCount ? "var(--warn-bg)" : colors.accentSoft }}>
                      <strong style={{ color: xAuditErrorCount ? "var(--warn-fg)" : colors.accent }}>{xAuditErrorCount ? `预检查发现 ${xAuditErrorCount} 个错误` : "预检查通过"}</strong>
                      {xResult.audit.issues.length > 0 && (
                        <ul style={{ margin: ".35rem 0 0 1.1rem", padding: 0 }}>
                          {xResult.audit.issues.map((issue, index) => <li key={`${issue.code}-${index}`}>[{issue.severity}] {issue.message}</li>)}
                        </ul>
                      )}
                    </div>
                    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: ".6rem", marginTop: ".8rem" }}>
                      <button type="button" style={secondaryButtonStyle} onClick={() => void copyXTitle()}>复制标题</button>
                      <button type="button" style={smallButtonStyle} onClick={() => void copyXBody()}>复制正文到 X</button>
                      <button type="button" style={secondaryButtonStyle} onClick={() => downloadXArticleHtml(xResult.html, xResult.title, slug)}>下载 HTML</button>
                      {xMessage && <span className="hint" role="status">{xMessage}</span>}
                    </div>
                    {xResult.mediaAssets.length > 0 && (
                      <div style={{ marginTop: ".9rem", padding: ".75rem", background: colors.surface, border: `1px solid ${colors.line}`, borderRadius: 9 }}>
                        <strong>图片与图表资源（PNG）</strong>
                        <p className="hint" style={{ margin: ".35rem 0 .65rem" }}>X Articles 粘贴正文时会移除内嵌图片；请在正文编号的 [图 N] 占位符处逐张粘贴或上传下列图片。</p>
                        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: ".65rem" }}>
                          {xResult.mediaAssets.map((asset) => (
                            <div key={`${asset.index}-${asset.filename}`} style={{ padding: ".55rem", border: `1px solid ${colors.line}`, borderRadius: 8, background: colors.surfaceSoft }}>
                              <img src={asset.dataUri} alt={asset.alt || asset.filename} style={{ display: "block", width: "100%", maxHeight: 110, objectFit: "contain", background: "#fff", borderRadius: 6 }} />
                              <div style={{ marginTop: ".45rem", fontSize: ".84rem", overflowWrap: "anywhere" }}>
                                <strong>#{asset.index}</strong> {asset.caption || asset.alt || asset.filename}<br />
                                <span className="hint">{asset.filename} · {formatBytes(asset.bytes)}</span>
                              </div>
                              <div style={{ display: "flex", gap: ".45rem", marginTop: ".5rem" }}>
                                <button type="button" style={secondaryButtonStyle} onClick={() => void copyXAsset(asset)}>复制 PNG</button>
                                <button type="button" style={secondaryButtonStyle} onClick={() => downloadMediaAsset(asset)}>下载 PNG</button>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                    <div style={{ maxHeight: 360, overflowY: "auto", marginTop: ".8rem", padding: "1rem", background: "#ffffff", color: "#222", border: `1px solid ${colors.line}`, borderRadius: 10 }}>
                      <div dangerouslySetInnerHTML={{ __html: xResult.html }} />
                    </div>
                  </>
                )}
              </section>
            )}

            {target === "baidu-ku" && (
              <section style={sectionStyle} aria-labelledby="ku-publish-title">
                <h3 id="ku-publish-title" style={{ margin: 0, fontSize: "1rem" }}>发布到如流知识库</h3>
                <p className="hint" style={{ margin: ".35rem 0 0" }}>通过 DeepSeek Harness（DSH）按 <code>ku-md-upload</code> 规范自动修复格式隐患、发布并完成 JSON 回读验证。</p>
                <div style={{ display: "flex", flexWrap: "wrap", gap: ".4rem 1rem", marginTop: ".65rem" }}>
                  <label className="check">
                    <input type="radio" name="ku-mode" checked={kuMode === "update"} onChange={() => setKuMode("update")} />
                    更新已有文档
                  </label>
                  <label className="check">
                    <input type="radio" name="ku-mode" checked={kuMode === "create"} onChange={() => setKuMode("create")} />
                    创建新文档
                  </label>
                </div>
                {detectedKu?.uuapUsername && (
                  <p className="hint" style={{ margin: ".45rem 0 0" }}>
                    已自动复用本机 <code>ku-doc-manage</code> 配置：
                    {detectedKu.nickname ? `${detectedKu.nickname} (${detectedKu.uuapUsername})` : detectedKu.uuapUsername}
                    {detectedKu.kuRepoId ? ` · 个人知识库：${detectedKu.kuRepoName || detectedKu.kuRepoId} (${detectedKu.kuRepoId})` : ""}
                    {detectedKu.defaultParentHint ? ` · 默认目录：${detectedKu.defaultParentHint}` : ""}
                  </p>
                )}
                {savedTarget && (
                  <p className="hint">
                    已发布到如流知识库：
                    {isHttpUrl(savedTarget.remoteUrl) ? <a href={savedTarget.remoteUrl} target="_blank" rel="noreferrer">{savedTarget.remoteUrl}</a> : (savedTarget.remoteUrl || savedTarget.remoteId)}
                    {isHttpUrl(savedTarget.remoteUrl) ? <> · <a href={savedTarget.remoteUrl} target="_blank" rel="noreferrer">打开如流文档 ↗</a></> : null}
                    {savedTarget.lastVerifiedAt ? ` · 最近验证 ${new Date(savedTarget.lastVerifiedAt).toLocaleString()}` : ""}
                  </p>
                )}
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(230px, 1fr))", gap: ".75rem", marginTop: ".65rem" }}>
                  {kuMode === "update" ? (
                    <label>Ku 文档 URL 或 docId
                      <input style={inputStyle} value={docInput} onChange={(event) => setDocInput(event.target.value)} placeholder="https://ku.baidu-int.com/knowledge/..." />
                    </label>
                  ) : (
                    <label>新文档标题
                      <input style={inputStyle} value={kuTitle} onChange={(event) => setKuTitle(event.target.value)} />
                    </label>
                  )}
                  <label>UUAP username（可选，自动识别）
                    <input style={inputStyle} value={username} onChange={(event) => setUsername(event.target.value)} placeholder={detectedKu?.uuapUsername ? `默认：${detectedKu.uuapUsername}` : "自动读取本机环境"} autoComplete="username" />
                  </label>
                  <label>repoId（可选，默认个人知识库）
                    <input style={inputStyle} value={repoId} onChange={(event) => setRepoId(event.target.value)} placeholder={detectedKu?.kuRepoId ? `默认：${detectedKu.kuRepoName || ""} (${detectedKu.kuRepoId})` : "留空使用个人知识库"} />
                  </label>
                  <label>parentDocId（可选，默认智能体创作空间）
                    <input style={inputStyle} value={parentDocId} onChange={(event) => setParentDocId(event.target.value)} placeholder="留空默认写入「智能体创作空间」" />
                  </label>
                </div>
                <div style={{ display: "flex", gap: ".6rem", marginTop: ".8rem" }}>
                  <button type="button" style={smallButtonStyle} disabled={preflightBusy} aria-busy={preflightBusy} onClick={() => void runPreflight()}>
                    {preflightBusy ? "检查中…" : "运行预检查"}
                  </button>
                </div>
                {preflightError && <p className="error" role="alert">{preflightError}</p>}
                {preflight && (
                  <div style={{ marginTop: ".8rem", display: "grid", gap: ".7rem" }}>
                    <div style={{ padding: ".65rem", borderRadius: 8, background: colors.surface }}>
                      <strong>能力状态</strong>
                      <div className="hint">ku CLI：{preflight.capabilities.kuCli ? "可用" : "缺失"} · python3：{preflight.capabilities.python3 ? "可用" : "缺失"} · authEnv：{preflight.capabilities.authEnv ? "已配置" : "缺失"}</div>
                    </div>
                    {hasDiagramHardBlock && (
                      <div style={{ padding: ".65rem", borderRadius: 8, background: "var(--warn-bg)", color: "var(--warn-fg)" }}>
                        <strong>硬阻断：目标文档含原生 &lt;diagram&gt;</strong>
                        <p style={{ margin: ".3rem 0" }}>{preflight.hardBlock || `检测到 ${preflight.diagramCount} 个原生 diagram；cover 会把它们降级成纯文本。`}</p>
                        <label className="check">
                          <input type="checkbox" checked={confirmDiagramOverwrite} onChange={(event) => setConfirmDiagramOverwrite(event.target.checked)} />
                          我确认接受覆盖原生 diagram 的风险
                        </label>
                      </div>
                    )}
                    {preflight.boldHazards.length > 0 && <div><strong>加粗风险</strong>{findingsList(preflight.boldHazards)}</div>}
                    {preflight.jsxWarnings.length > 0 && <div><strong>JSX/裸 &lt; 行警告</strong>{findingsList(preflight.jsxWarnings)}</div>}
                    {preflight.nonImageLocalLinks.length > 0 && <div><strong>本地非图片链接</strong>{findingsList(preflight.nonImageLocalLinks)}</div>}
                    {preflight.warnings && preflight.warnings.length > 0 && (
                      <ul style={{ margin: 0, paddingLeft: "1.1rem" }}>{preflight.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
                    )}
                    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: ".6rem" }}>
                      <button
                        type="button"
                        style={smallButtonStyle}
                        disabled={publishBusy || !kuCanAttempt || (hasDiagramHardBlock && !confirmDiagramOverwrite)}
                        onClick={() => void startPublish()}
                      >
                        {publishBusy ? "排队中…" : kuMode === "update" ? "重新发布到 Ku" : "发布到 Ku"}
                      </button>
                      {!kuCanAttempt && <span className="hint">预检查未满足发布条件</span>}
                    </div>
                  </div>
                )}
                {publishError && <p className="error" role="alert">{publishError}</p>}
                {publishMessage && <p className="hint" role="status">{publishMessage}</p>}
                {jobId && (
                  <div style={{ marginTop: ".8rem", padding: ".75rem", background: colors.surface, border: `1px solid ${colors.line}`, borderRadius: 9 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", gap: ".7rem", alignItems: "center" }}>
                      <strong>发布任务 {job?.status ?? "queued"}</strong>
                      {(job?.status === "queued" || job?.status === "running") && <button type="button" style={secondaryButtonStyle} onClick={() => void cancelJob()}>取消任务</button>}
                    </div>
                    {docUrl && job?.status === "done" && (
                      <p>
                        {completedKuLabel}：
                        {docUrlLink ? <a href={docUrlLink} target="_blank" rel="noreferrer">{docUrl}</a> : docUrl}
                        {docUrlLink ? <> · <a href={docUrlLink} target="_blank" rel="noreferrer">打开如流文档 ↗</a></> : null}
                      </p>
                    )}
                    {job?.error && <p className="error" role="alert">{job.error}</p>}
                    {fixesApplied.length > 0 && (
                      <div>
                        <strong>DSH 自动修复项</strong>
                        <ul style={{ margin: ".35rem 0 0 1.1rem", padding: 0 }}>
                          {fixesApplied.map((fix, index) => <li key={`${fix}-${index}`}>{fix}</li>)}
                        </ul>
                      </div>
                    )}
                    {verifiedCounts && (
                      <div>
                        <strong>回读验证计数</strong>
                        <pre style={{ whiteSpace: "pre-wrap", margin: ".35rem 0 0", fontSize: ".82rem" }}>{JSON.stringify(verifiedCounts, null, 2)}</pre>
                      </div>
                    )}
                    <pre className="logs" style={{ maxHeight: 220, overflowY: "auto", whiteSpace: "pre-wrap" }}>{jobLogs.map((log) => `[${log.createdAt}] ${log.level}: ${log.message}`).join("\n") || "暂无日志"}</pre>
                  </div>
                )}
              </section>
            )}
          </>
        )}
      </section>
    </dialog>
  );
}
