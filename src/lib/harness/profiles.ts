import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { HarnessProfile } from "./types";

const profileSchema = z.object({
  adapter: z.string().min(1),
  model: z.string().min(1),
  timeout_sec: z.number().int().positive().max(3600).default(300),
  thinking: z.boolean().default(false),
  context_budget_chars: z.number().int().positive().max(500000).default(48000),
  tools: z.object({
    web_search: z.object({ enabled: z.boolean().default(false), provider: z.string().default("deepseek") }).default({ enabled: false, provider: "deepseek" }),
    read_url: z.object({ enabled: z.boolean().default(false) }).default({ enabled: false }),
    mcp_servers: z.array(z.object({ name: z.string().min(1), enabled: z.boolean().default(true), url: z.string().url().default("https://mcp.deepwiki.com/mcp") })).default([]),
  }),
  defaults: z.object({ language: z.enum(["zh", "en"]).default("zh"), output_format: z.string().default("knowledge-sea-v1") }).default({ language: "zh", output_format: "knowledge-sea-v1" }),
});
const fileSchema = z.object({ profiles: z.record(z.string(), profileSchema) });

export function loadProfiles(root = process.cwd()): Map<string, HarnessProfile> {
  const file = join(root, "config", "profiles.yml");
  if (!existsSync(file)) throw new Error(`缺少 Harness Profile 配置：${file}`);
  const parsed = fileSchema.safeParse(parseYaml(readFileSync(file, "utf8")));
  if (!parsed.success) throw new Error(`config/profiles.yml 配置无效：${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  return new Map(
    Object.entries(parsed.data.profiles).map(([id, p]) => [
      id,
      {
        id,
        adapter: p.adapter,
        model: p.model,
        timeoutSec: p.timeout_sec,
        thinking: p.thinking,
        contextBudgetChars: p.context_budget_chars,
        tools: {
          webSearch: p.tools.web_search,
          readUrl: p.tools.read_url,
          mcpServers: p.tools.mcp_servers,
        },
        defaults: { language: p.defaults.language, outputFormat: p.defaults.output_format },
      } satisfies HarnessProfile,
    ]),
  );
}

export function getProfile(id: string, root = process.cwd()): HarnessProfile {
  const profile = loadProfiles(root).get(id);
  if (!profile) throw new Error(`未知 Harness Profile：${id}`);
  return profile;
}
