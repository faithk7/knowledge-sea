export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled";
export type NoteKind = "note" | "question";
export type NoteStatus = "open" | "queued" | "answered" | "resolved";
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
  runAfter: string;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  cancelRequested: boolean;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};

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
