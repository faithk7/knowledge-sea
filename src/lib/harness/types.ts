export type HarnessProfile = {
  id: string;
  adapter: string;
  model: string;
  timeoutSec: number;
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
  repos?: string[];
  workingDir?: string;
  signal: AbortSignal;
  onLog: (level: "info" | "warn" | "error", msg: string) => void;
}

export type HarnessCitation = { label: string; url?: string; source: string };

export interface HarnessResult {
  outputText: string;
  artifactsDir?: string;
  citations?: HarnessCitation[];
  usage?: { inputTokens?: number; outputTokens?: number; durationMs: number };
}

export interface HarnessAdapter {
  readonly id: string;
  run(req: HarnessRequest): Promise<HarnessResult>;
}
