export type HarnessBackend =
  | {
      id: string;
      type: "dsh";
      binary: string;
      dshProfile: string;
      approvalPolicy: "ask" | "never";
      permissionMode?: string;
      articleWorkspaceWrite?: boolean;
      provider: string;
      api: "anthropic-messages" | "openai-completions";
      baseUrl: string;
      apiKeyEnv: string;
      useDshCredentials: boolean;
      reasoning?: "off" | "high" | "max";
      patchPath?: string;
    }
  | {
      id: string;
      type: "deepseek-api";
      baseUrl: string;
      apiKeyEnv: string;
    }
  | {
      id: string;
      type: "openai-compatible";
      baseUrl: string;
      apiKeyEnv: string;
    };

export type HarnessProfile = {
  id: string;
  adapter: string;
  backend: HarnessBackend;
  model: string;
  timeoutSec: number;
  idleTimeoutSec?: number;
  thinking: boolean;
  contextBudgetChars: number;
  tools: {
    webSearch: { enabled: boolean; provider: string };
    readUrl: { enabled: boolean };
    mcpServers: Array<{ name: string; enabled: boolean; url: string }>;
  };
  defaults: { language: "zh" | "en"; outputFormat: string };
};

export interface HarnessRequest {
  jobId: string;
  jobType: "generate_article" | "answer_question" | string;
  profile: HarnessProfile;
  systemPrompt: string;
  userPrompt: string;
  articleTitle?: string;
  repos?: string[];
  workingDir?: string;
  draftStore?: { queue: import("../store/queue").QueueStore; owner: string; root?: string; fingerprint?: string };
  signal: AbortSignal;
  onLog: (level: "info" | "warn" | "error", msg: string) => void;
  onActivity?: () => void;
}

export type HarnessCitation = { label: string; url?: string; source: string };

export interface HarnessResult {
  outputText: string;
  artifactsDir?: string;
  citations?: HarnessCitation[];
  usage?: { inputTokens?: number; outputTokens?: number; durationMs: number };
  truncated?: boolean;
}

export interface HarnessAdapter {
  readonly id: string;
  run(req: HarnessRequest): Promise<HarnessResult>;
}
