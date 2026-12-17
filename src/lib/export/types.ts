export type ExportTargetId = "wechat-mp" | "x-article" | "baidu-ku" | (string & {});
export type ExportMode = "copy-html" | "download-html" | "publish";

export type ExportNoteReply = {
  id?: string;
  author: "user" | "assistant";
  body: string;
  createdAt?: string;
  sources?: unknown;
};

export type ExportNote = {
  id: string;
  kind?: "note" | "question" | string;
  status?: "open" | "queued" | "answered" | "resolved" | string;
  body: string;
  quoteExact?: string | null;
  quoteRaw?: string | null;
  snippetLanguage?: string | null;
  createdAt?: string;
  replies?: ExportNoteReply[];
};

export type ExportDocument = {
  slug: string;
  title: string;
  markdown: string;
  /** Local image sources mapped to self-contained data URIs. Keys accept both ./assets/x.png and assets/x.png. */
  assets?: Record<string, string>;
  notes?: ExportNote[];
  metadata?: Record<string, unknown>;
};

export type ResolvedAsset = {
  source: string;
  dataUri: string;
  mimeType: string;
  bytes: number;
};

export type AuditIssue = {
  severity: "error" | "warning" | "info";
  code: string;
  message: string;
  details?: unknown;
};

export type AuditReport = {
  target: ExportTargetId;
  issues: AuditIssue[];
  mermaidCount: number;
  mermaidFailures: number;
  imageCount: number;
  imageBytes: number;
  footnoteCount: number;
  codeCount: number;
  codeFallbackLanguages: string[];
  notesCount: number;
  payloadBytes: number;
  plainTextBytes: number;
};

export type LocalArtifact = {
  kind: "html" | "text" | "markdown" | "json";
  filename: string;
  mimeType: string;
  content: string;
};

export type WeChatMermaidBlock = {
  /** Zero-based Mermaid block order in the article body. */
  index: number;
  source: string;
  title?: string;
};

export type WeChatPrepareResult = {
  document: ExportDocument;
  mermaidBlocks: WeChatMermaidBlock[];
};

export type WeChatExportResult = {
  html: string;
  plainText: string;
  audit: AuditReport;
  references: string[];
  artifacts: LocalArtifact[];
};

export type XArticleMediaAsset = {
  index: number;
  kind: "mermaid" | "image";
  filename: string;
  alt: string;
  caption?: string;
  dataUri: string;
  mimeType: string;
  bytes: number;
};

export type XArticleExportResult = {
  title: string;
  html: string;
  clipboardHtml: string;
  plainText: string;
  mediaAssets: XArticleMediaAsset[];
  audit: AuditReport;
  artifacts: LocalArtifact[];
};

export type KuCapabilityStatus = {
  kuCli: boolean;
  python3: boolean;
  authEnv: boolean;
};

export type KuPreflightFinding = {
  line?: number;
  message: string;
  excerpt?: string;
};

export type KuPreflightResult = {
  ok: boolean;
  canPublish: boolean;
  capabilities: KuCapabilityStatus;
  diagramCount: number;
  hardBlock?: string | null;
  boldHazards: KuPreflightFinding[];
  jsxWarnings: KuPreflightFinding[];
  nonImageLocalLinks: KuPreflightFinding[];
  longHeadings?: KuPreflightFinding[];
  warnings?: string[];
  payloadPath?: string;
  metaPath?: string;
  meta?: Record<string, unknown>;
};

export type PublishTargetRecord = {
  slug: string;
  target: ExportTargetId;
  remoteId: string;
  remoteUrl?: string | null;
  repoId?: string | null;
  parentDocId?: string | null;
  lastJobId?: string | null;
  lastPayloadHash?: string | null;
  lastVerifiedAt?: string | null;
  createdAt: string;
  updatedAt: string;
};

export type PublishSettings = {
  uuapUsername?: string;
  kuRepoId?: string;
  kuParentDocId?: string;
  [key: string]: unknown;
};

export type DetectedKuEnvironment = {
  uuapUsername?: string | null;
  nickname?: string | null;
  kuRepoId?: string | null;
  kuRepoName?: string | null;
  kuRepoUrl?: string | null;
  kuBinPath?: string | null;
  defaultParentHint?: string | null;
  authReady?: boolean;
};

export type ExportTargetCapabilities = {
  label: string;
  description: string;
  modes: ExportMode[];
  supportsNotes: boolean;
  requiresBrowser: boolean;
  writesRemote: boolean;
  usesCredentials: boolean;
};

export type ExportArtifacts = {
  artifacts: LocalArtifact[];
  audit: AuditReport;
};

export type ExportTargetDescriptor = ExportTargetCapabilities & {
  id: ExportTargetId;
};

export type ExportAdapter<PrepareResult = unknown, PublishResult = unknown> = {
  id: ExportTargetId;
  capabilities: ExportTargetCapabilities;
  prepare?: (input: { slug: string; title: string; local: boolean }) => Promise<PrepareResult>;
  export?: (document: ExportDocument, options?: Record<string, unknown>) => Promise<ExportArtifacts> | ExportArtifacts;
  publish?: (input: Record<string, unknown>) => Promise<PublishResult>;
};
