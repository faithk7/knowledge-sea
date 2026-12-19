import type { HarnessProfile } from "../harness/types";
import type { Job } from "../store/types";
import type { QueueStore } from "../store/queue";
import type { StateStore } from "../store/state";
import type { z } from "zod";

export type JobContext<TPayload> = {
  job: Job;
  payload: TPayload;
  profile: HarnessProfile;
  signal: AbortSignal;
  queue: QueueStore;
  state: StateStore;
  log: (level: "info" | "warn" | "error", message: string) => void;
  onActivity: () => void;
};

export type JobHandler<TPayload = unknown, TResult = unknown> = {
  type: string;
  payloadSchema: z.ZodType<TPayload>;
  execute: (ctx: JobContext<TPayload>) => Promise<TResult>;
};
