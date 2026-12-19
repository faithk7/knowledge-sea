import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { HarnessBackend, HarnessProfile } from "./types";

const dshBackendSchema = z.object({
  type: z.literal("dsh"),
  binary: z.string().min(1).default("dsh"),
  dsh_profile: z.string().min(1).default("headless"),
  approval_policy: z.enum(["ask", "never"]).default("never"),
  permission_mode: z.string().min(1).optional(),
  article_workspace_write: z.boolean().optional(),
  provider: z.string().min(1),
  api: z.enum(["anthropic-messages", "openai-completions"]).default("anthropic-messages"),
  base_url: z.string().url(),
  api_key_env: z.string().min(1),
  use_dsh_credentials: z.boolean().default(true),
  reasoning: z.enum(["off", "high", "max"]).optional(),
  patch_path: z.string().min(1).optional(),
});

const httpBackendSchema = z.object({
  type: z.enum(["deepseek-api", "openai-compatible"]),
  base_url: z.string().url(),
  api_key_env: z.string().min(1),
});

const backendSchema = z.discriminatedUnion("type", [dshBackendSchema, httpBackendSchema]);

const profileSchema = z.object({
  adapter: z.string().min(1),
  backend: z.string().min(1).optional(),
  model: z.string().min(1),
  timeout_sec: z.number().int().positive().max(10800).default(300),
  idle_timeout_sec: z.number().int().positive().max(10800).optional(),
  thinking: z.boolean().default(false),
  context_budget_chars: z.number().int().positive().max(500000).default(48000),
  tools: z.object({
    web_search: z.object({ enabled: z.boolean().default(false), provider: z.string().default("deepseek") }).default({ enabled: false, provider: "deepseek" }),
    read_url: z.object({ enabled: z.boolean().default(false) }).default({ enabled: false }),
    mcp_servers: z.array(z.object({ name: z.string().min(1), enabled: z.boolean().default(true), url: z.string().url().default("https://mcp.deepwiki.com/mcp") })).default([]),
  }),
  defaults: z.object({ language: z.enum(["zh", "en"]).default("zh"), output_format: z.string().default("knowledge-sea-v1") }).default({ language: "zh", output_format: "knowledge-sea-v1" }),
});

const fileSchema = z.object({
  backends: z.record(z.string(), backendSchema).default({}),
  profiles: z.record(z.string(), profileSchema),
});

const defaultBackend: HarnessBackend = {
  id: "deepseek-official",
  type: "deepseek-api",
  baseUrl: "https://api.deepseek.com",
  apiKeyEnv: "DEEPSEEK_API_KEY",
};

function toBackend(id: string, raw: z.infer<typeof backendSchema>): HarnessBackend {
  if (raw.type === "dsh") {
    return {
      id,
      type: "dsh",
      binary: raw.binary,
      dshProfile: raw.dsh_profile,
      approvalPolicy: raw.approval_policy,
      permissionMode: raw.permission_mode,
      articleWorkspaceWrite: raw.article_workspace_write,
      provider: raw.provider,
      api: raw.api,
      baseUrl: raw.base_url,
      apiKeyEnv: raw.api_key_env,
      useDshCredentials: raw.use_dsh_credentials,
      reasoning: raw.reasoning,
      patchPath: raw.patch_path,
    };
  }
  return { id, type: raw.type, baseUrl: raw.base_url, apiKeyEnv: raw.api_key_env };
}

function readConfig(root = process.cwd()) {
  const file = join(root, "config", "profiles.yml");
  if (!existsSync(file)) throw new Error(`缺少 Harness Profile 配置：${file}`);
  const parsed = fileSchema.safeParse(parseYaml(readFileSync(file, "utf8")));
  if (!parsed.success) throw new Error(`config/profiles.yml 配置无效：${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  const backends = new Map<string, HarnessBackend>(
    Object.entries(parsed.data.backends).map(([id, b]) => [id, toBackend(id, b)]),
  );
  return { backends, profiles: parsed.data.profiles };
}

export function loadBackends(root = process.cwd()): Map<string, HarnessBackend> {
  return readConfig(root).backends;
}

export function loadProfiles(root = process.cwd()): Map<string, HarnessProfile> {
  const { backends, profiles } = readConfig(root);
  const envBackend = process.env.KNOWLEDGE_SEA_BACKEND?.trim();
  const envModel = process.env.KNOWLEDGE_SEA_MODEL?.trim();
  return new Map(
    Object.entries(profiles).map(([id, p]) => {
      const backendId = envBackend || p.backend;
      const backend = backendId ? backends.get(backendId) : defaultBackend;
      if (!backend) throw new Error(`Profile「${id}」引用了未知后端「${backendId}」`);
      return [
        id,
        {
          id,
          adapter: p.adapter,
          backend,
          model: envModel || p.model,
          timeoutSec: p.timeout_sec,
          idleTimeoutSec: p.idle_timeout_sec,
          thinking: p.thinking,
          contextBudgetChars: p.context_budget_chars,
          tools: {
            webSearch: p.tools.web_search,
            readUrl: p.tools.read_url,
            mcpServers: p.tools.mcp_servers,
          },
          defaults: { language: p.defaults.language, outputFormat: p.defaults.output_format },
        } satisfies HarnessProfile,
      ];
    }),
  );
}

export function getProfile(id: string, root = process.cwd()): HarnessProfile {
  const profile = loadProfiles(root).get(id);
  if (!profile) throw new Error(`未知 Harness Profile：${id}`);
  return profile;
}
