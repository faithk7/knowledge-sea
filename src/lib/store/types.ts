export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled";
export type NoteKind = "note" | "question";
export type NoteStatus = "open" | "queued" | "answered" | "resolved";
export type SnippetKind = "paragraph" | "heading" | "code" | "quote" | "list-item" | "table";
export type TopicStatus = "backlog" | "queued" | "running" | "done" | "failed";

export type Note = {
  id: string;
  slug: string;
  kind: NoteKind;
  status: NoteStatus;
  blockId: string | null;
  quoteExact: string | null;
  quotePrefix: string | null;
  quoteSuffix: string | null;
  quoteRaw: string | null;
  snippetKind: SnippetKind | null;
  snippetLanguage: string | null;
  blockIndex: number | null;
  anchorSection: string | null;
  anchorArticleUpdatedAt: string | null;
  body: string;
  createdAt: string;
  updatedAt: string;
};

export type NoteReply = {
  id: string;
  noteId: string;
  author: "user" | "assistant";
  body: string;
  sourcesJson: string | null;
  jobId: string | null;
  createdAt: string;
};

export type Topic = {
  id: string;
  title: string;
  prompt: string;
  repos: string[];
  profileId: string;
  status: TopicStatus;
  suggestedTopics: string[];
  suggestedTags: string[];
  resultSlug: string | null;
  latestJobId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type Job = {
  id: string;
  type: string;
  idempotencyKey: string | null;
  profileId: string;
  payloadJson: string;
  resultJson: string | null;
  status: JobStatus;
  priority: number;
  attempts: number;
  maxAttempts: number;
  rateLimitRetries: number;
  rateLimitWaitMs: number;
  attemptStartedAt?: string | null;
  lastActivityAt?: string | null;
  timeoutSec?: number | null;
  idleTimeoutSec?: number | null;
  runAfter: string;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  cancelRequested: boolean;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};


export type PublishTargetRecord = {
  slug: string;
  target: string;
  remoteId: string;
  remoteUrl: string | null;
  repoId: string | null;
  parentDocId: string | null;
  lastJobId: string | null;
  lastPayloadHash: string | null;
  lastVerifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type StoredPublishSettings = Record<string, unknown>;

export type JobLog = {
  id: number;
  jobId: string;
  level: "info" | "warn" | "error" | string;
  message: string;
  createdAt: string;
};

export type ArticleSourceInfo = {
  origin?: "manual" | "generated";
  profile?: string;
  repos?: string[];
  references?: string[];
  generated_at?: string;
};
