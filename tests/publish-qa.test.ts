import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import type { Article } from "../src/lib/content/load";
import { openDatabase } from "../src/lib/db";
import { QueueStore } from "../src/lib/store/queue";
import { DeepSeekHarnessAdapter, DshEventParser, buildDshPatchYaml, resolveDshCandidatesWith } from "../src/lib/harness/deepseek";
import { answerSystemPrompt, articleSystemPrompt, rewriteSystemPrompt } from "../src/lib/harness/prompts";
import { callMcpTool } from "../src/lib/harness/mcp";
import { getProfile } from "../src/lib/harness/profiles";
import { buildQuestionContext } from "../src/lib/qa/context";
import { buildRewriteContext } from "../src/lib/rewrite/context";
import { publishStagedArticle } from "../src/lib/store/publish";
import type { Note, NoteReply } from "../src/lib/store/types";

let root: string;
const file = (path: string, content: string) => {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
};
const articleFile = (slug: string, body = "正文") => file(`content/articles/${slug}/index.md`, `---
slug: ${slug}
title: 标题 ${slug}
summary: 摘要
topics: [agents]
tags: [setup]
language: zh
status: published
access: free
published_at: 2026-09-15
---

${body}
`);
const staged = (slug: string, extra = "", body = "生成正文") => {
  const dir = join(root, ".data", "staging", slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.md"), `---
slug: ${slug}
title: 新文章
summary: 新摘要
topics: [agents]
tags: [setup]
language: zh
status: published
access: free
published_at: 2026-09-16
${extra}
---

${body}
`);
  return dir;
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ks-publish-"));
  file("content/taxonomy.yml", "topics:\n  - {id: agents, label: Agent}\ntags:\n  - {id: setup, label: 安装}\n");
  articleFile("existing");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("atomic publication gate", () => {
  it("publishes validated markdown and copies assets", async () => {
    const dir = staged("new-article", "", "![图](./assets/a.png)");
    mkdirSync(join(dir, "assets"), { recursive: true });
    writeFileSync(join(dir, "assets", "a.png"), "png");
    const result = await publishStagedArticle(dir, root);
    expect(result.slug).toBe("new-article");
    expect(existsSync(join(root, "content", "articles", "new-article", "index.md"))).toBe(true);
    expect(existsSync(join(root, "public", "media", result.assets[0]!.name))).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });

  it("rejects invalid taxonomy or unsafe markdown without touching the formal library", async () => {
    const bad = staged("bad", "", "<script>alert(1)</script>");
    await expect(publishStagedArticle(bad, root)).rejects.toThrow("原始 HTML");
    expect(existsSync(join(root, "content", "articles", "bad"))).toBe(false);
    writeFileSync(join(bad, "index.md"), readFileSync(join(bad, "index.md"), "utf8").replace("topics: [agents]", "topics: [ghost]"));
    await expect(publishStagedArticle(bad, root)).rejects.toThrow("不在 taxonomy.yml");
    expect(existsSync(join(root, "content", "articles", "bad"))).toBe(false);
  });

  it("rejects stray non-image files in staged output", async () => {
    const dir = staged("bad-files");
    writeFileSync(join(dir, "payload.js"), "alert(1)");
    await expect(publishStagedArticle(dir, root)).rejects.toThrow("只允许 index.md");
    expect(existsSync(join(root, "content", "articles", "bad-files"))).toBe(false);
  });

  it("rejects duplicate slugs before rename", async () => {
    await expect(publishStagedArticle(staged("existing"), root)).rejects.toThrow("已存在");
    expect(readFileSync(join(root, "content", "articles", "existing", "index.md"), "utf8")).toContain("标题 existing");
  });

  it("requires mechanism sections for generated repository articles", async () => {
    const dir = staged("missing-mechanisms", "source: {origin: generated, repos: ['https://github.com/org/repo']}",
      "## 总览\n\n```mermaid\nflowchart TD\n    accTitle: 系统总览\n    A --> B\n```");
    await expect(publishStagedArticle(dir, root)).rejects.toThrow("至少需要一个「机制：名称」章节");
  });

  it("requires a diagram within each mechanism and accepts text diagrams", async () => {
    const textDiagram = "```text\n请求 → 路由 → 执行器\n```";
    const dir = staged("missing-diagram", "source: {origin: generated, repos: ['https://github.com/org/repo']}",
      `### 机制一：请求路由\n\n#### 交互图\n\n${textDiagram}\n\n### 机制：失败恢复\n\n失败后重新入队。\n\n### 实践建议\n\n${textDiagram}`);
    await expect(publishStagedArticle(dir, root)).rejects.toThrow("「机制:失败恢复」需要一张");
    expect(existsSync(join(root, "content", "articles", "missing-diagram"))).toBe(false);

    const index = join(dir, "index.md");
    writeFileSync(index, readFileSync(index, "utf8").replace("失败后重新入队。", "```text\n失败 → 延迟 → 重新入队\n```"));
    await expect(publishStagedArticle(dir, root)).resolves.toMatchObject({ slug: "missing-diagram" });
  });
  it("overwrites an existing article only after validation and keeps a rollback snapshot", async () => {
    const originalPath = join(root, "content", "articles", "existing", "index.md");
    const original = readFileSync(originalPath, "utf8");
    const dir = staged("existing", "updated_at: 2026-09-17", "改写后的正文");
    const result = await publishStagedArticle(dir, root, { overwriteSlug: "existing", revisionId: "job-1" });
    expect(result.backupPath).toBeTruthy();
    expect(result.backupPath).toContain(join(".data", "revisions", "existing"));
    expect(readFileSync(result.backupPath!, "utf8")).toBe(original);
    expect(readFileSync(originalPath, "utf8")).toContain("改写后的正文");
    expect(readFileSync(originalPath, "utf8")).toContain("updated_at: 2026-09-17");
    expect(existsSync(dir)).toBe(false);
  });

  it("rejects leaked frontmatter at the start of the body but allows ordinary horizontal rules", async () => {
    const leaked = staged("leaked-frontmatter", "", `---
slug: leaked-frontmatter
title: 泄漏标题
summary: 泄漏摘要
---

正文`);
    await expect(publishStagedArticle(leaked, root)).rejects.toThrow("frontmatter");
    expect(existsSync(join(root, "content", "articles", "leaked-frontmatter"))).toBe(false);

    const horizontal = staged("horizontal-rule", "", `前半部分。

---

后半部分。`);
    await expect(publishStagedArticle(horizontal, root)).resolves.toMatchObject({ slug: "horizontal-rule" });
    expect(existsSync(join(root, "content", "articles", "horizontal-rule", "index.md"))).toBe(true);
  });

  it("refuses overwrite slug mismatches and invalid rewrites before touching the existing article", async () => {
    const originalPath = join(root, "content", "articles", "existing", "index.md");
    const original = readFileSync(originalPath, "utf8");
    const mismatch = staged("existing");
    writeFileSync(join(mismatch, "index.md"), readFileSync(join(mismatch, "index.md"), "utf8").replace("slug: existing", "slug: other"));
    await expect(publishStagedArticle(mismatch, root, { overwriteSlug: "existing" })).rejects.toThrow("不一致");
    expect(readFileSync(originalPath, "utf8")).toBe(original);
    expect(existsSync(join(root, ".data", "revisions", "existing"))).toBe(false);

    const invalid = staged("existing", "", "<script>alert(1)</script>");
    await expect(publishStagedArticle(invalid, root, { overwriteSlug: "existing" })).rejects.toThrow("原始 HTML");
    expect(readFileSync(originalPath, "utf8")).toBe(original);
    expect(existsSync(join(root, ".data", "revisions", "existing"))).toBe(false);
  });
});

describe("question context packing", () => {
  it("always keeps the user question and thread while prioritizing metadata and anchor text", () => {
    const longQuestion = "这是一个必须完整保留的问题？".repeat(20);
    const article: Article = {
      slug: "a", title: "标题", summary: "摘要", topics: ["agents"], tags: ["setup"], language: "zh", publishedAt: "", recommended: false,
      related: [], updatedAt: null, html: "", markdown: "## 机制\n\n锚定内容\n\n" + "正文".repeat(1500), plainText: "", headings: [],
      source: { origin: "generated", repos: ["https://github.com/org/repo"], references: [] },
    };
    const note: Note = {
      id: "n", slug: "a", kind: "question", status: "open", blockId: null, quoteExact: "锚定内容", quotePrefix: null, quoteSuffix: null,
      quoteRaw: null,
      snippetKind: null,
      snippetLanguage: null,
      blockIndex: null,
      anchorSection: null,
      anchorArticleUpdatedAt: null,
      body: longQuestion, createdAt: "", updatedAt: "",
    };
    const context = buildQuestionContext({ article, note, replies: [], budgetChars: 1800 });
    expect(context).toContain(longQuestion);
    expect(context).toContain("文章元数据");
    expect(context).toContain("锚定内容");
    expect(context).toContain("DeepWiki 提示");
    expect(context).toContain("https://github.com/org/repo");
    expect(context.length).toBeLessThanOrEqual(2000);
  });
});

describe("rewrite context packing", () => {
  const rewriteArticle = (markdown: string): Article => ({
    slug: "rewrite-me", title: "原文标题", summary: "原文摘要", topics: ["agents"], tags: ["setup"], language: "zh", publishedAt: "2026-09-15T00:00:00.000Z", recommended: false,
    related: [], updatedAt: null, html: "", markdown, plainText: "", headings: [],
    source: { origin: "generated", repos: ["https://github.com/org/repo"], references: ["https://example.com/ref"] },
  });
  const rewriteNote = (id: string, body: string, quoteExact: string | null = null): Note => ({
    id, slug: "rewrite-me", kind: id.startsWith("q") ? "question" : "note", status: "open", blockId: null,
    quoteExact, quotePrefix: null, quoteSuffix: null,
    quoteRaw: null, snippetKind: null, snippetLanguage: null, blockIndex: null, anchorSection: null, anchorArticleUpdatedAt: null,
    body, createdAt: "", updatedAt: "",
  });

  it("keeps the complete instruction and groups notes with replies by anchored section", () => {
    const instruction = `必须完整保留的改写指令${"很长".repeat(80)}`;
    const article = rewriteArticle("## 机制：调度\n\n调度器先占槽再执行。\n\n## 部署\n\n使用两个进程。\n");
    const notes = [rewriteNote("q1", "占槽失败时会释放吗？", "调度器先占槽再执行。"), rewriteNote("n2", "这里应说明进程边界", "使用两个进程。")];
    const replies: NoteReply[] = [
      { id: "r1", noteId: "q1", author: "assistant", body: "会释放，超时路径也要讲清楚。", sourcesJson: null, jobId: null, createdAt: "" },
      { id: "r2", noteId: "q1", author: "user", body: "那取消请求呢？", sourcesJson: null, jobId: null, createdAt: "" },
    ];
    const context = buildRewriteContext({ article, instruction, notes, replies, budgetChars: 5000, useDeepWiki: true });
    expect(context).toContain(instruction);
    expect(context).toContain("# 纳入的笔记与问答（按锚定章节分组）");
    expect(context).toContain("## 机制:调度");
    expect(context).toContain("## 部署");
    expect(context.indexOf("## 机制:调度")).toBeLessThan(context.indexOf("## 部署"));
    expect(context).toContain("类型：问题；状态：open");
    expect(context).toContain("已有回答：会释放，超时路径也要讲清楚。");
    expect(context).toContain("用户追问：那取消请求呢？");
    expect(context).toContain("slug：rewrite-me");
    expect(context).toContain("source.references：https://example.com/ref");
    expect(context).toContain("DeepWiki 提示");
    expect(context).toContain("# 基础改写指引（始终遵守）");
    expect(context).toContain("### 相关高星 GitHub 仓库");
    expect(context).toContain("### 相关深度文章与官方资料");
    expect(context.trimEnd().endsWith("source.references）。")).toBe(true);
    expect(context.length).toBeLessThanOrEqual(5000);
  });

  it("omits replies when includeReplies is false and uses default guidance without an instruction", () => {
    const article = rewriteArticle("## 机制\n\n内容\n");
    const note = rewriteNote("q1", "问题", "内容");
    const reply: NoteReply = { id: "r", noteId: "q1", author: "assistant", body: "不应出现", sourcesJson: null, jobId: null, createdAt: "" };
    const context = buildRewriteContext({ article, instruction: "", notes: [note], replies: [reply], budgetChars: 3000, useDeepWiki: false, includeReplies: false });
    expect(context).toContain("吸收下列笔记与问答");
    expect(context).not.toContain("不应出现");
    expect(context).not.toContain("DeepWiki 提示");
  });
});

describe("rewrite prompt", () => {
  it("reuses visualization and reproducible-code standards while requiring note and Q&A synthesis", () => {
    const prompt = rewriteSystemPrompt({ topics: [{ id: "agents", label: "Agent" }], tags: [] });
    expect(prompt).toContain("以可视化为主、避免大段纯文字堆砌");
    const article = articleSystemPrompt({ topics: [], tags: [] });
    for (const marker of [
      "==关键结论==", "::principle[", "::warning[", "::success[", "mindmap", "timeline",
      "解释性注释一律使用简体中文", "JSON 等不支持注释", "UML 组件图", "UML 类图", "跨组件交互必须用 UML 时序图",
      "每种主要用法", "每个组件和每个子系统", "设计理念", "带预期结果的边界测试",
    ]) {
      expect(prompt).toContain(marker);
      expect(article).toContain(marker);
    }
    expect(prompt).toContain("局部改写只在涉及的范围内");
    expect(prompt).toContain("为表中每个核心组件写一个小节");
    expect(prompt).toContain("该组件的 Mermaid 图和 1–2 段已核验的源码片段");
    expect(prompt).toContain("把复现思路融入每个组件和关键机制的讲解，不单列复刻章节");
    expect(prompt).toContain("单张图节点 ≤ 8 个");
    expect(prompt).toContain("优先 `flowchart TD`（纵向）");
    expect(prompt).toContain("节点文案 ≤ 12 个汉字");
    expect(prompt).toContain("分支标签 ≤ 6 个字");
    expect(prompt).toContain("同一个判断节点不要挂 5 个以上分支");
    expect(prompt).toContain("deep-research-sources");
    expect(prompt).toContain("dynamic-research-workflow");
    expect(prompt).toContain("允许并鼓励你按 dynamic-research-workflow 技能动态调用 `workflow` 或 `subagent`");
    expect(prompt).toContain("任务分级矩阵");
    expect(prompt).toContain("单一写作者不变量");
    expect(prompt).toContain("文末「## 参考来源」按改写专用的三分组检查与完善");
    expect(prompt).toContain("### 目标仓库与核心源码");
    expect(prompt).toContain("相关高星 GitHub 仓库");
    expect(prompt).toContain("相关深度文章与官方资料");
    expect(prompt).toContain("必须严格从上述已有清单的 ID 中精确选择");
    expect(prompt).toContain("tags（2–5 个）按三级优先级生成并遵守强规范");
    expect(prompt).toContain("优先复用已有标签清单 ID");
    expect(prompt).toContain("其次直接复用已提供的 GitHub 仓库 Topics");
    expect(prompt).toContain("postmessage-rpc");
    expect(prompt).toContain("iframe-sandbox");
    expect(prompt).toContain("event-sourcing");
    expect(prompt).toContain("严禁使用泛词");
    expect(prompt).toContain("stateDiagram-v2");
    expect(prompt).toContain("可视化配可复现的核心代码片段");
    expect(prompt).toContain("8–30 行");
    expect(prompt).toContain("改写专用规则");
    expect(prompt).toContain("融入其锚定章节");
    expect(prompt).toContain("不要逐字粘贴问答日志");
    expect(prompt).toContain("严禁虚构 API");
  });
});

describe("MCP client session propagation", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("forwards Mcp-Session-Id from initialize to subsequent requests", async () => {
    const seenHeaders: Array<string | null> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seenHeaders.push(headers.get("mcp-session-id"));
      const body = JSON.parse(String(init?.body)) as { id?: number; method?: string };
      if (body.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), {
          headers: { "content-type": "application/json", "mcp-session-id": "sess-42" },
        });
      }
      if (body.method === "notifications/initialized") return new Response("", { status: 202 });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "wiki-ok" }] } }), {
        headers: { "content-type": "application/json" },
      });
    }));
    const text = await callMcpTool("https://mcp.example.test/mcp", "ask_wiki_question", { repoName: "a/b" }, new AbortController().signal);
    expect(text).toBe("wiki-ok");
    expect(seenHeaders).toEqual([null, "sess-42", "sess-42"]);
  });
});

describe("configurable harness backends", () => {
  afterEach(() => {
    delete process.env.KNOWLEDGE_SEA_BACKEND;
    delete process.env.KNOWLEDGE_SEA_MODEL;
    delete process.env.ONEAPI_COMATE_API_KEY;
    vi.unstubAllGlobals();
  });

  it("loads dsh-oneapi backend by default and allows env backend/model overrides", () => {
    const profile = getProfile("deep-research-default");
    expect(profile.backend.type).toBe("dsh");
    expect(profile.backend.id).toBe("dsh-oneapi");
    expect(profile.model).toBe("DeepSeek-V4.1-Flash-1214");
    expect(profile.timeoutSec).toBe(10800);
    expect(profile.idleTimeoutSec).toBe(900);
    expect(profile.contextBudgetChars).toBe(240000);

    if (profile.backend.type !== "dsh") throw new Error("Expected dsh backend");
    type PatchEntry = { id: string; disabled?: boolean; config?: Record<string, unknown> };
    const answerPatch = parseYaml(buildDshPatchYaml(profile.backend, profile.model, true, "answer_question")) as PatchEntry[];
    const retryPath = ["config", "providers", profile.backend.provider, "retryPolicy"];
    expect(answerPatch[2]).toHaveProperty([...retryPath, "retryableCodes"], ["EMPTY_RESPONSE", "SERVER", "TIMEOUT", "TRANSPORT"]);
    expect(answerPatch.map((e) => e.id)).toEqual([
      "credentials",
      "agent-default-model",
      "llm-pi-ai",
      "tool-workflow",
      "tool-subagent",
      "tool-subagent-fork",
    ]);
    expect(answerPatch.slice(3)).toEqual([
      { id: "tool-workflow", disabled: true },
      { id: "tool-subagent", disabled: true },
      { id: "tool-subagent-fork", disabled: true },
    ]);
    expect(answerPatch.some((entry) => entry.id === "skill-filesystem")).toBe(false);

    for (const jobType of ["generate_article", "rewrite_article"] as const) {
      const entries = parseYaml(buildDshPatchYaml(profile.backend, profile.model, true, jobType)) as PatchEntry[];
      expect(entries.map((entry) => entry.id)).toEqual([
        "credentials",
        "agent-default-model",
        "llm-pi-ai",
        "skill-filesystem",
        "subagent",
        "workflow-ptc",
        "tool-workflow",
        "ptc-runtime",
        "tool-web",
        "web-fetch-http",
        "web-search-deepseek",
        "web-deepseek-api",
        "tool-fs-search",
      ]);
      expect(entries[2]).toHaveProperty(retryPath, expect.objectContaining({
        mode: "normal", maxRetries: 3,
        retryableCodes: ["EMPTY_RESPONSE", "SERVER", "TIMEOUT", "TRANSPORT", "MALFORMED_RESPONSE"],
        backoff: expect.objectContaining({ initialDelayMs: 15000, maxDelayMs: 90000 }),
      }));
      expect(entries.find((e) => e.id === "tool-fs-search")?.config).toMatchObject({ sampleOverCapGlobResults: false });
      expect(entries[3]?.config).toEqual({ includeDefaultRoots: false, customSkillDirs: [join(process.cwd(), "config", "dsh-skills")] });
      expect(entries[4]?.config).toEqual({ maxDepth: 1, maxActiveSubagents: 3 });
      expect(entries[5]?.config).toEqual({ maxConcurrentAgents: 3, maxTotalAgents: 30 });
      expect(entries[6]?.config).toEqual({ enableRunInBackground: false, maxResultChars: 160000 });
      expect(entries[8]?.config).toMatchObject({ searchMaxQueries: 30, searchMaxResults: 30, fetchMaxOutputChars: 400000 });
    }

    const repairPatch = parseYaml(buildDshPatchYaml(profile.backend, profile.model, true, "repair_diagrams")) as PatchEntry[];
    expect(repairPatch[2]).toHaveProperty(["config", "providers", profile.backend.provider, "reasoning"], "high");
    expect(repairPatch[2]).toHaveProperty(["config", "providers", profile.backend.provider, "models", 0, "maxTokens"], 65536);
    expect(repairPatch.slice(3)).toEqual([
      { id: "tool-workflow", disabled: true },
      { id: "tool-subagent", disabled: true },
      { id: "tool-subagent-fork", disabled: true },
    ]);

    const kuProfile = getProfile("ku-publish-default");
    expect(kuProfile.backend.type).toBe("dsh");
    if (kuProfile.backend.type !== "dsh") throw new Error("Expected dsh backend");
    expect(kuProfile.backend.id).toBe("dsh-oneapi-publish");
    expect(kuProfile.model).toBe(profile.model);
    expect(kuProfile.backend.permissionMode).toBe("danger-full-access");
    const kuPatch = parseYaml(buildDshPatchYaml(kuProfile.backend, kuProfile.model, true, "publish_baidu_ku")) as PatchEntry[];
    expect(kuPatch.map((e) => e.id)).toEqual([
      "credentials",
      "agent-default-model",
      "llm-pi-ai",
      "skill-filesystem",
      "tool-workflow",
      "tool-subagent",
      "tool-subagent-fork",
    ]);
    expect(kuPatch[3]?.config).toEqual({ includeDefaultRoots: false, customSkillDirs: [join(process.cwd(), "config", "dsh-skills")] });

    process.env.KNOWLEDGE_SEA_BACKEND = "oneapi-http";
    process.env.KNOWLEDGE_SEA_MODEL = "DeepSeek-V4.1-Flash";
    const overridden = getProfile("deep-research-default");
    expect(overridden.backend.type).toBe("openai-compatible");
    expect(overridden.model).toBe("DeepSeek-V4.1-Flash");
  });

  it("parses dynamic workflow and subagent events without leaking prompts or payloads", () => {
    const parser = new DshEventParser();
    const line = (event: unknown) => JSON.stringify(event);

    expect(parser.parseLine(line({ type: "text", text: "普通正文片段" }))).toEqual([]);
    expect(parser.lastProgress).toBe(true);
    expect(parser.parseLine(line({
      type: "tool_call",
      callId: "w1",
      tool: "workflow",
      input: {
        script: "SECRET-SCRIPT",
        meta: {
          name: "repo-deep-dive\n内部",
          description: "desc",
          phases: [{ title: "架构侦察\n源码" }, { title: "证据综合" }, { title: "   " }],
        },
      },
    }))[0]).toEqual(["info", "DSH：启动动态工作流「repo-deep-dive 内部」（阶段：架构侦察 源码 → 证据综合）"]);
    expect(parser.parseLine(line({
      type: "tool_result",
      callId: "w1",
      status: "completed",
      result: 'workflow "repo-deep-dive" completed (3 agents).\nReturn value:\n{}',
    }))[0]).toEqual(["info", "DSH：动态工作流完成（子代理数：3）"]);

    expect(parser.parseLine(line({ type: "tool_call", callId: "w-object", tool: "workflow", input: { meta: { name: "source-walkthrough", description: "desc" } } }))[0]).toEqual(["info", "DSH：启动动态工作流「source-walkthrough」"]);
    expect(parser.parseLine(line({
      type: "tool_result",
      callId: "w-object",
      status: "completed",
      result: { kind: "foreground", runId: "r1", agentsStarted: 4, result: {} },
    }))[0]).toEqual(["info", "DSH：动态工作流完成（子代理数：4）"]);

    parser.parseLine(line({ type: "tool_call", callId: "w-json", tool: "workflow", input: { meta: { name: "compare-repos", description: "desc" } } }));
    expect(parser.parseLine(line({
      type: "tool_result",
      callId: "w-json",
      status: "completed",
      result: JSON.stringify({ kind: "foreground", agentsStarted: 5, result: {} }),
    }))[0]).toEqual(["info", "DSH：动态工作流完成（子代理数：5）"]);

    parser.parseLine(line({ type: "tool_call", callId: "w-plain", tool: "workflow", input: { meta: { name: "single-phase", description: "desc" } } }));
    expect(parser.parseLine(line({
      type: "tool_result",
      callId: "w-plain",
      status: "completed",
      result: 'workflow "single-phase" completed.\nReturn value:\n{}',
    }))[0]).toEqual(["info", "DSH：工具 workflow 完成"]);

    expect(parser.parseLine(line({
      type: "tool_call",
      callId: "w-anon",
      tool: "workflow",
      input: { script: "SECRET-SCRIPT", meta: { description: "desc" } },
    }))[0]).toEqual(["info", "DSH：调用工具 workflow"]);
    const errorLog = parser.parseLine(line({
      type: "tool_result",
      callId: "w-anon",
      status: "error",
      result: "SECRET-ERROR-PAYLOAD",
    }))[0]?.[1];
    expect(errorLog).toBe("DSH：工具 workflow 失败");
    expect(errorLog).not.toContain("SECRET");

    expect(parser.parseLine(line({
      type: "tool_call",
      callId: "w-long",
      tool: "workflow",
      input: { meta: { name: `${"仓".repeat(65)}\n后缀`, description: "desc", phases: [{ title: "深".repeat(30) }] } },
    }))[0]).toEqual(["info", `DSH：启动动态工作流「${"仓".repeat(60)}」（阶段：${"深".repeat(24)}）`]);

    const subagentLog = parser.parseLine(line({
      type: "tool_call",
      callId: "s1",
      tool: "subagent",
      input: { description: "分析 并发\n协议", prompt: "SECRET-PROMPT" },
    }))[0]?.[1];
    expect(subagentLog).toBe("DSH：委派子代理（分析 并发 协议）");
    expect(subagentLog).not.toContain("SECRET");
    expect(parser.parseLine(line({
      type: "tool_call",
      callId: "s2",
      tool: "subagent_fork",
      input: { label: "审查证据一致性", prompt: "SECRET-PROMPT" },
    }))[0]).toEqual(["info", "DSH：委派子代理（审查证据一致性）"]);
    expect(parser.parseLine(line({
      type: "tool_call",
      callId: "s3",
      tool: "subagent",
      input: { name: "repo-scout", description: "描述", label: "标签", prompt: "SECRET-PROMPT" },
    }))[0]).toEqual(["info", "DSH：委派子代理（repo-scout）"]);
    expect(parser.parseLine(line({
      type: "tool_call",
      callId: "s4",
      tool: "subagent",
      input: { prompt: "SECRET-PROMPT" },
    }))[0]).toEqual(["info", "DSH：调用工具 subagent"]);
  });

  it("resumes a truncated section after a failed retry and a lost DSH session", async () => {
    const db = openDatabase(":memory:");
    const queue = new QueueStore(db);
    const profile = getProfile("deep-research-default");
    if (profile.backend.type !== "dsh") throw new Error("Expected dsh backend");
    const binary = join(process.cwd(), "tests/fixtures/dsh-continuation.cjs");
    const backend = { ...profile.backend, binary };
    const { job } = queue.enqueueJob({ type: "rewrite_article", payload: {}, profileId: profile.id });
    queue.claimNext("worker");
    const onLog = vi.fn();
    const run = () => new DeepSeekHarnessAdapter().run({
      jobId: job.id, jobType: "rewrite_article", workingDir: root,
      profile: { ...profile, backend },
      draftStore: { queue, owner: "worker", root }, systemPrompt: "写文章", userPrompt: "改写",
      signal: new AbortController().signal, onLog,
    });
    await expect(run()).rejects.toThrow("续写未衔接");
    queue.finishFailed(job.id, "worker", "failed");
    queue.retryJob(job.id);
    queue.claimNext("worker");
    expect((await run()).outputText).toBe("---\nslug: test\n---\n\n## 已完成\n\n保留\n\n## 中断\n\n完整\n\n## 参考来源\n\n- 资料");
    expect(JSON.stringify(onLog.mock.calls)).toContain("续写（4/12）");
    expect(JSON.stringify(onLog.mock.calls)).not.toContain("伪标题");
    expect(queue.completeJob(job.id, "worker", {})).toBe(true);
    expect(db.prepare("SELECT * FROM article_drafts").all()).toHaveLength(0);
    db.close();
  });

  it("rejects a reference heading inside code and stops a repeated truncation", async () => {
    const profile = getProfile("deep-research-default");
    if (profile.backend.type !== "dsh") throw new Error("Expected dsh backend");
    const binary = join(root, "truncated.cjs");
    writeFileSync(binary, `#!/usr/bin/env node
const mode = process.argv[process.argv.indexOf("--permission-mode") + 1];
require("node:assert/strict").equal(mode, process.cwd() === require("node:fs").realpathSync(__dirname) ? "read-only" : "workspace-write");
const resumed = process.argv.includes("--session-id");
const completed = resumed && require("node:fs").existsSync(require("node:path").join(__dirname, "finish"));
const text = completed ? "## 标题\\n\\n~~~ts\\n## 参考来源\\n- 示例" : "## 标题\\n\\n截断";
console.log(JSON.stringify({ type: "final", sessionId: "session-test", text,
  reason: { kind: completed ? "completed" : "max-tokens" } }));
process.exitCode = completed ? 0 : 1;`, { mode: 0o755 });
    const backend = { ...profile.backend, binary };
    const run = (jobType: string) => new DeepSeekHarnessAdapter().run({
      jobId: "limit", jobType, workingDir: root, profile: { ...profile, backend },
      systemPrompt: "写文章", userPrompt: "改写", signal: new AbortController().signal, onLog: vi.fn(),
    });
    await expect(run("answer_question")).rejects.toMatchObject({ retryable: false, message: expect.stringContaining("回答达到") });
    await expect(run("generate_article")).rejects.toMatchObject({ retryable: false, message: expect.stringContaining("无进展") });
    file("finish", "");
    await expect(run("rewrite_article")).rejects.toThrow("续写缺少完整参考来源");
  });

  it("binds local drafts to the lease and clears them on changed inputs or cancellation", () => {
    const db = openDatabase(":memory:");
    const queue = new QueueStore(db);
    const { job } = queue.enqueueJob({ type: "rewrite_article", payload: {}, profileId: "default" });
    const draft = { sessionId: "session-test", markdown: "partial", maxTokens: 32768 };
    queue.claimNext("worker");
    expect(() => queue.saveArticleDraft(job.id, "stale", "a", draft)).toThrow("租约");
    queue.saveArticleDraft(job.id, "worker", "a", draft);
    expect(queue.articleDraft(job.id, "b")).toBeUndefined();
    queue.finishFailed(job.id, "worker", "failed");
    queue.retryJob(job.id, { payloadJson: '{"instruction":"new"}' });
    expect(queue.articleDraft(job.id, "a")).toBeUndefined();
    const claimed = queue.claimNext("worker")!;
    queue.saveArticleDraft(job.id, "worker", "a", draft);
    queue.scheduleRetry(claimed, "timeout");
    expect(queue.articleDraft(job.id, "a")).toEqual({ ...draft, repairSource: null });
    queue.cancelJob(job.id);
    expect(queue.articleDraft(job.id, "a")).toBeUndefined();
    db.close();
  });

  it("classifies missing explicit DSH binary as permanent and skips dangling symlinks", async () => {
    const profile = getProfile("repo-qa-default");
    if (profile.backend.type !== "dsh") throw new Error("Expected dsh backend");
    const missing = join(root, "does-not-exist-dsh");
    await expect(new DeepSeekHarnessAdapter().run({
      jobId: "missing", jobType: "answer_question", workingDir: root,
      profile: { ...profile, backend: { ...profile.backend, binary: missing } },
      systemPrompt: "sys", userPrompt: "usr", signal: new AbortController().signal, onLog: vi.fn(),
    })).rejects.toMatchObject({ retryable: false, message: expect.stringContaining(missing) });

    const { symlinkSync } = await import("node:fs");
    const primaryDir = join(root, "dsh-primary");
    const fallbackDir = join(root, "dsh-fallback");
    mkdirSync(primaryDir, { recursive: true });
    mkdirSync(fallbackDir, { recursive: true });
    const dangling = join(primaryDir, "dsh");
    symlinkSync(join(root, "missing-target"), dangling);
    const healthy = join(fallbackDir, "dsh");
    writeFileSync(healthy, "#!/bin/sh\necho 1.0.0\n", { mode: 0o755 });
    const list = resolveDshCandidatesWith("dsh", { pathEnv: `${primaryDir}:${fallbackDir}`, appFallbacks: [] });
    expect(list.explicit).toBe(false);
    expect(list.candidates[0]).toBe(healthy);
    expect(list.skipped.some((item) => item.path === dangling)).toBe(true);

    const startupBroken = join(root, "dsh-startup-broken");
    writeFileSync(startupBroken, "#!/bin/sh\ncat >/dev/null\necho \"Error: ERR_MODULE_NOT_FOUND commander\" >&2\nexit 1\n", { mode: 0o755 });
    await expect(new DeepSeekHarnessAdapter().run({
      jobId: "startup-broken", jobType: "answer_question", workingDir: root,
      profile: { ...profile, backend: { ...profile.backend, binary: startupBroken } },
      systemPrompt: "sys", userPrompt: "usr", signal: new AbortController().signal, onLog: vi.fn(),
    })).rejects.toMatchObject({ retryable: false, message: expect.stringContaining("ERR_MODULE_NOT_FOUND") });
  });

  it("uses DSH structured progress without logging internal text or tool payloads, and returns the final answer", async () => {
    const profile = getProfile("deep-research-default");
    if (profile.backend.type !== "dsh") throw new Error("Expected dsh backend");
    const binary = join(root, "dsh-fixture.cjs");
    writeFileSync(binary, `#!/usr/bin/env node
if (!process.argv.includes("--json")) process.exit(1);
process.stdin.resume();
process.stdin.on("end", () => {
  const send = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
  send({ type: "session" });
  send({ type: "status", phase: "step_start", step: 1 });
  send({ type: "thinking", text: "internal-fixture" });
  send({ type: "text", text: "研究进度：正在核对模块职责。" });
  send({ type: "tool_call", tool: "web_search", callId: "call-1", input: { query: "private-fixture" } });
  send({ type: "tool_result", callId: "call-1", status: "error", result: "private-fixture" });
  send({ type: "final", text: "最终文章" });
});`, { mode: 0o755 });
    const onLog = vi.fn();
    const result = await new DeepSeekHarnessAdapter().run({
      jobId: "progress-test",
      jobType: "generate_article",
      profile: { ...profile, backend: { ...profile.backend, binary } },
      systemPrompt: "写文章",
      userPrompt: "研究主题",
      signal: new AbortController().signal,
      onLog,
    });
    expect(result.outputText).toBe("最终文章");
    expect(onLog.mock.calls.slice(1)).toEqual([
      ["info", "DSH：会话已启动"],
      ["info", "DSH：开始分析步骤 1"],
      ["info", "研究进度：正在核对模块职责。"],
      ["info", "DSH：调用工具 web_search"],
      ["warn", "DSH：工具 web_search 失败"],
      ["info", "DSH：已收到最终结果"],
    ]);
  });

  it("persists a cleared stale DSH session before the next failure", async () => {
    const profile = getProfile("deep-research-default");
    if (profile.backend.type !== "dsh") throw new Error("Expected dsh backend");
    const binary = join(process.cwd(), "tests/fixtures/dsh-stale-session.cjs");
    const db = openDatabase(":memory:");
    const queue = new QueueStore(db);
    const { job } = queue.enqueueJob({ type: "generate_article", payload: {}, profileId: profile.id });
    queue.claimNext("worker");
    const fingerprint = "stable-fingerprint";
    queue.saveArticleDraft(job.id, "worker", fingerprint, { sessionId: "dead", markdown: "## 中断\n\n截断", maxTokens: 32768 });
    await expect(new DeepSeekHarnessAdapter().run({
      jobId: job.id,
      jobType: "generate_article",
      profile: { ...profile, backend: { ...profile.backend, binary } },
      systemPrompt: "写文章",
      userPrompt: "研究主题",
      workingDir: root,
      draftStore: { queue, owner: "worker", root, fingerprint },
      signal: new AbortController().signal,
      onLog: vi.fn(),
    })).rejects.toThrow("dsh 退出码 1");
    expect(existsSync(join(root, ".data", "research", job.id, `ks-dsh-${fingerprint}`, "fresh"))).toBe(true);
    expect(queue.articleDraft(job.id, fingerprint)?.sessionId).toBe("");
    db.close();
  });

  it("recognizes structured DSH limits and flags a publish after tool execution", async () => {
    const profile = getProfile("ku-publish-default");
    if (profile.backend.type !== "dsh") throw new Error("Expected dsh backend");
    const backend = { ...profile.backend, binary: join(process.cwd(), "tests/fixtures/dsh-rate-limit.cjs") };
    const run = new DeepSeekHarnessAdapter().run({
      jobId: "publish", jobType: "publish_baidu_ku", profile: { ...profile, backend }, workingDir: root,
      systemPrompt: "sys", userPrompt: "usr", signal: new AbortController().signal, onLog: vi.fn(),
    });
    await expect(run).rejects.toMatchObject({ retryAfterMs: 47000, publishStarted: true });
  });

  it("respects HTTP Retry-After and treats exhausted quota as permanent", async () => {
    process.env.KNOWLEDGE_SEA_BACKEND = "oneapi-http";
    process.env.ONEAPI_COMATE_API_KEY = "test-key";
    const run = () => new DeepSeekHarnessAdapter().run({
      jobId: "limit", jobType: "answer_question", profile: getProfile("repo-qa-default"),
      systemPrompt: "sys", userPrompt: "usr", signal: new AbortController().signal, onLog: vi.fn(),
    });
    const date = new Date(Date.now() + 90000).toUTCString();
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response("busy", { status: 429, headers: { "retry-after": "75" } }))
      .mockResolvedValueOnce(new Response("busy", { status: 429, headers: { "retry-after": date } }))
      .mockResolvedValueOnce(new Response("busy", { status: 429, headers: { "retry-after": "bad" } }))
      .mockResolvedValueOnce(new Response("insufficient_quota", { status: 429 })));
    await expect(run()).rejects.toMatchObject({ retryAfterMs: 75000 });
    await expect(run()).rejects.toMatchObject({ retryAfterMs: expect.closeTo(89000, -4) });
    await expect(run()).rejects.toMatchObject({ retryAfterMs: null });
    await expect(run()).rejects.toMatchObject({ retryable: false });
  });

  it("sends clean OpenAI-compatible payload for openai-compatible backends", async () => {
    process.env.KNOWLEDGE_SEA_BACKEND = "oneapi-http";
    process.env.ONEAPI_COMATE_API_KEY = "test-key";
    let sentUrl = "";
    let sentBody: Record<string, unknown> = {};
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      sentUrl = url;
      sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ choices: [{ message: { content: "oneapi-ok" } }] }), {
        headers: { "content-type": "application/json" },
      });
    }));
    const adapter = new DeepSeekHarnessAdapter();
    const res = await adapter.run({
      jobId: "j1",
      jobType: "answer_question",
      profile: getProfile("repo-qa-default"),
      systemPrompt: "sys",
      userPrompt: "usr",
      signal: new AbortController().signal,
      onLog: () => {},
    });
    expect(res.outputText).toBe("oneapi-ok");
    expect(sentUrl).toBe("https://oneapi-comate.baidu-int.com/v1/chat/completions");
    expect(sentBody.model).toBe("DeepSeek-V4.1-Flash-1214");
    expect(sentBody.thinking).toBeUndefined();
    expect(sentBody.tools).toBeUndefined();
  });

  it("skips throttled DeepWiki without delaying model calls", async () => {
    process.env.KNOWLEDGE_SEA_BACKEND = "oneapi-http";
    process.env.ONEAPI_COMATE_API_KEY = "test-key";
    const profile = getProfile("deep-research-default");
    profile.tools.mcpServers[0]!.url = "https://wiki.example.org/mcp";
    const fetch = vi.fn(async (url: string) => url.endsWith("/mcp")
      ? new Response("busy", { status: 429, headers: { "Retry-After": "60" } })
      : Response.json({ choices: [{ message: { content: "article" } }] }));
    vi.stubGlobal("fetch", fetch);
    const run = () => new DeepSeekHarnessAdapter().run({
      jobId: "wiki", jobType: "generate_article", profile, repos: ["https://github.com/org/repo"],
      systemPrompt: "sys", userPrompt: "usr", signal: new AbortController().signal, onLog: vi.fn(),
    });
    expect((await run()).outputText).toBe("article");
    expect((await run()).outputText).toBe("article");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("asks DeepWiki for topic-specific diagram evidence before sending the article prompt", async () => {
    process.env.KNOWLEDGE_SEA_BACKEND = "oneapi-http";
    process.env.ONEAPI_COMATE_API_KEY = "test-key";
    const calls = vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (url.endsWith("/chat/completions")) {
        expect(body.messages[1].content).toContain("Router.route → Renderer.draw\n源码：src/router.ts");
        return Response.json({ choices: [{ message: { content: "article" } }] });
      }
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (body.method === "initialize") return Response.json({ id: body.id, result: {} });
      expect(body.params.name).toBe("ask_wiki_question");
      expect(body.params.arguments.repoName).toBe("org/repo");
      expect(body.params.arguments.question).toContain("呈现路由");
      expect(body.params.arguments.question).toContain("目录到运行组件的映射");
      expect(body.params.arguments.question).toContain("源码路径");
      expect(body.params.arguments.question).toContain("接口与实现或组合关系");
      expect(body.params.arguments.question).toContain("时序图");
      expect(body.params.arguments.question).not.toContain("额外写作要求");
      return Response.json({ id: body.id, result: { content: [{ text: "Router.route → Renderer.draw\n源码：src/router.ts" }] } });
    });
    vi.stubGlobal("fetch", calls);
    const result = await new DeepSeekHarnessAdapter().run({
      jobId: "article-job",
      jobType: "generate_article",
      articleTitle: "呈现路由",
      repos: ["https://github.com/org/repo"],
      profile: getProfile("deep-research-default"),
      systemPrompt: "写作技能",
      userPrompt: "额外写作要求",
      signal: new AbortController().signal,
      onLog: () => {},
    });
    expect(calls).toHaveBeenCalledTimes(4);
    expect(result.citations).toContainEqual({ label: "DeepWiki: org/repo", url: "https://deepwiki.com/org/repo", source: "deepwiki" });
  });
  it("fetches multiple DeepWiki repos concurrently, preserves input order, and tolerates one failure", async () => {
    process.env.KNOWLEDGE_SEA_BACKEND = "oneapi-http";
    process.env.ONEAPI_COMATE_API_KEY = "test-key";
    type FetchBody = {
      id?: number;
      method?: string;
      params?: { name?: string; arguments?: { repoName?: string } };
      messages?: Array<{ content?: string }>;
    };
    let activeWikiCalls = 0;
    let maxActiveWikiCalls = 0;
    const wikiCallsStarted: string[] = [];
    const onLog = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as FetchBody;
      if (url.endsWith("/chat/completions")) {
        const prompt = body.messages?.[1]?.content ?? "";
        expect(prompt.indexOf("### org/slow")).toBeGreaterThanOrEqual(0);
        expect(prompt.indexOf("### org/fast")).toBeGreaterThan(prompt.indexOf("### org/slow"));
        expect(prompt).not.toContain("### org/broken");
        return Response.json({ choices: [{ message: { content: "article" } }] });
      }
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (body.method === "initialize") return Response.json({ id: body.id, result: {} });
      if (body.method === "tools/call") {
        const repo = body.params?.arguments?.repoName ?? "";
        wikiCallsStarted.push(repo);
        activeWikiCalls += 1;
        maxActiveWikiCalls = Math.max(maxActiveWikiCalls, activeWikiCalls);
        await new Promise((resolve) => setTimeout(resolve, repo === "org/slow" ? 80 : repo === "org/broken" ? 30 : 10));
        activeWikiCalls -= 1;
        if (repo === "org/broken") {
          return Response.json({ id: body.id, result: { isError: true, content: [{ text: "broken wiki" }] } });
        }
        return Response.json({ id: body.id, result: { content: [{ text: `wiki-${repo}` }] } });
      }
      throw new Error(`unexpected fetch ${url}`);
    }));
    const result = await new DeepSeekHarnessAdapter().run({
      jobId: "parallel-wiki",
      jobType: "generate_article",
      articleTitle: "并行仓库研究",
      repos: ["https://github.com/org/slow", "https://github.com/org/broken", "https://github.com/org/fast"],
      profile: getProfile("deep-research-default"),
      systemPrompt: "写作技能",
      userPrompt: "额外写作要求",
      signal: new AbortController().signal,
      onLog,
    });
    expect(result.outputText).toBe("article");
    expect(maxActiveWikiCalls).toBe(3);
    expect(wikiCallsStarted).toEqual(expect.arrayContaining(["org/slow", "org/broken", "org/fast"]));
    expect((result.citations ?? []).filter((c) => c.source === "deepwiki")).toEqual([
      { label: "DeepWiki: org/slow", url: "https://deepwiki.com/org/slow", source: "deepwiki" },
      { label: "DeepWiki: org/fast", url: "https://deepwiki.com/org/fast", source: "deepwiki" },
    ]);
    expect(onLog).toHaveBeenCalledWith("warn", expect.stringContaining("org/broken"));
  });

  it("uses unique patch files for concurrent dsh processes and removes them afterwards", async () => {
    const profile = getProfile("deep-research-default");
    if (profile.backend.type !== "dsh") throw new Error("Expected dsh backend");
    const binary = join(root, "dsh-patch-fixture.cjs");
    const argsLog = join(root, "patch-args.txt");
    process.env.DSH_PATCH_ARGS_LOG = argsLog;
    writeFileSync(binary, `#!/usr/bin/env node
const fs = require("node:fs");
const patch = process.argv[process.argv.indexOf("--patch") + 1];
fs.appendFileSync(process.env.DSH_PATCH_ARGS_LOG, patch + "\\n");
process.stdin.resume();
process.stdin.on("end", () => setTimeout(() => {
  process.stdout.write(JSON.stringify({ type: "final", text: "ok" }) + "\\n");
}, 20));`, { mode: 0o755 });
    try {
      const adapter = new DeepSeekHarnessAdapter();
      const backend = { ...profile.backend, binary };
      const run = (jobId: string) => adapter.run({
        jobId,
        jobType: "answer_question",
        profile: { ...profile, backend },
        systemPrompt: "sys",
        userPrompt: "usr",
        workingDir: root,
        signal: new AbortController().signal,
        onLog: () => {},
      });
      await expect(Promise.all([run("patch-a"), run("patch-b")])).resolves.toEqual([
        expect.objectContaining({ outputText: "ok" }),
        expect.objectContaining({ outputText: "ok" }),
      ]);
      const patchFiles = readFileSync(argsLog, "utf8").trim().split("\n").filter(Boolean);
      expect(patchFiles).toHaveLength(2);
      expect(new Set(patchFiles).size).toBe(2);
      expect(patchFiles.some((file) => file.includes("patch-a"))).toBe(true);
      expect(patchFiles.some((file) => file.includes("patch-b"))).toBe(true);
      for (const file of patchFiles) expect(existsSync(file)).toBe(false);
    } finally {
      delete process.env.DSH_PATCH_ARGS_LOG;
    }
  });

  it("aborts only the cancelled dsh process while a sibling process keeps running", async () => {
    const profile = getProfile("deep-research-default");
    if (profile.backend.type !== "dsh") throw new Error("Expected dsh backend");
    const binary = join(root, "dsh-abort-fixture.cjs");
    writeFileSync(binary, `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on("end", () => setTimeout(() => {
  process.stdout.write(JSON.stringify({ type: "final", text: "survivor" }) + "\\n");
}, 150));`, { mode: 0o755 });
    const adapter = new DeepSeekHarnessAdapter();
    const backend = { ...profile.backend, binary };
    const run = (jobId: string, signal: AbortSignal) => adapter.run({
      jobId,
      jobType: "answer_question",
      profile: { ...profile, backend },
      systemPrompt: "sys",
      userPrompt: "usr",
      workingDir: root,
      signal,
      onLog: () => {},
    });
    const cancelled = new AbortController();
    const survivor = new AbortController();
    const first = run("abort-a", cancelled.signal).then(
      () => "completed",
      (error: unknown) => error instanceof Error ? error.message : String(error),
    );
    const second = run("abort-b", survivor.signal);
    await new Promise((resolve) => setTimeout(resolve, 30));
    cancelled.abort();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toContain("任务已取消或超时");
    expect(secondResult.outputText).toBe("survivor");
  });

  it("instructs generated articles to be visualization-heavy and paired with reproducible code snippets", () => {
    const prompt = articleSystemPrompt({
      topics: [{ id: "agents", label: "编程 Agent" }],
      tags: [{ id: "workflow", label: "工作流" }],
    });
    expect(prompt).toContain("以可视化为主、避免大段纯文字堆砌");
    expect(prompt).toContain("单张图节点 ≤ 8 个");
    expect(prompt).toContain("优先 `flowchart TD`（纵向）");
    expect(prompt).toContain("节点文案 ≤ 12 个汉字");
    expect(prompt).toContain("分支标签 ≤ 6 个字");
    expect(prompt).toContain("同一个判断节点不要挂 5 个以上分支");
    expect(prompt).toContain("deep-research-sources");
    expect(prompt).toContain("dynamic-research-workflow");
    expect(prompt).toContain("允许并鼓励你按 dynamic-research-workflow 技能动态调用 `workflow` 或 `subagent`");
    expect(prompt).toContain("任务分级矩阵");
    expect(prompt).toContain("单一写作者不变量");
    expect(prompt).toContain("新文章的文末 `## 参考来源` 仅包含以下两组");
    expect(prompt).toContain("不要为文末参考来源逐个查找或罗列目标仓库");
    expect(prompt).not.toContain("### 目标仓库与核心源码");
    expect(prompt).toContain("相关高星 GitHub 仓库");
    expect(prompt).toContain("相关深度文章与官方资料");
    expect(prompt).toContain("必须严格从上述已有清单的 ID 中精确选择");
    expect(prompt).toContain("tags（2–5 个）按三级优先级生成并遵守强规范");
    expect(prompt).toContain("优先复用已有标签清单 ID");
    expect(prompt).toContain("其次直接复用已提供的 GitHub 仓库 Topics");
    expect(prompt).toContain("postmessage-rpc");
    expect(prompt).toContain("iframe-sandbox");
    expect(prompt).toContain("event-sourcing");
    expect(prompt).toContain("严禁使用泛词");
    expect(prompt).toContain("stateDiagram-v2");
    expect(prompt).toContain("状态矩阵表");
    expect(prompt).toContain("材料未说明");
    expect(prompt).toContain("可视化配可复现的核心代码片段");
    expect(prompt).toContain("8–30 行");
    expect(prompt).toContain("严禁虚构不存在的 API");
    expect(answerSystemPrompt).not.toContain("dynamic-research-workflow");
    expect(answerSystemPrompt).not.toContain("workflow");
  });

  it("steps down DSH reasoning max -> high on zero-progress max-tokens and marks repair_diagrams truncated", async () => {
    const profile = getProfile("deep-research-default");
    if (profile.backend.type !== "dsh") throw new Error("Expected dsh backend");
    const binary = join(root, "dsh-max-tokens-fixture.cjs");
    const seenLog = join(root, "seen-reasoning.txt");
    writeFileSync(binary, `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv.includes("--version")) { console.log("0.3.0-rc.4"); process.exit(0); }
const patchPath = process.argv[process.argv.indexOf("--patch") + 1];
const yaml = fs.readFileSync(patchPath, "utf8");
const m = yaml.match(/reasoning:\\s*(max|high|off)/);
const reasoning = m ? m[1] : "off";
fs.appendFileSync(${JSON.stringify(seenLog)}, reasoning + "\\n");
process.stdin.resume();
process.stdin.on("end", () => {
  if (reasoning === "max") {
    process.stdout.write(JSON.stringify({ type: "session", sessionId: "s-ts" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "final", sessionId: "s-ts", text: "", reason: { kind: "max-tokens" } }) + "\\n");
    return;
  }
  if (process.env.TS_MOCK_MODE === "repair") {
    process.stdout.write(JSON.stringify({ type: "final", text: '[{"line":3}', reason: { kind: "max-tokens" } }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ type: "final", sessionId: "s-ts", text: "---\\nslug: ok\\n---\\n\\n## 正文\\n\\n完成\\n\\n## 参考来源\\n\\n无", reason: { kind: "completed" } }) + "\\n");
});`, { mode: 0o755 });
    const adapter = new DeepSeekHarnessAdapter();
    const backend = { ...profile.backend, binary };
    const articleRes = await adapter.run({
      jobId: "stepdown-article",
      jobType: "generate_article",
      profile: { ...profile, backend },
      systemPrompt: "sys",
      userPrompt: "usr",
      workingDir: root,
      signal: new AbortController().signal,
      onLog: () => {},
    });
    expect(articleRes.outputText).toContain("## 参考来源");
    expect(articleRes.truncated).toBeFalsy();
    expect(readFileSync(seenLog, "utf8").trim().split("\n")).toEqual(["max", "high"]);

    writeFileSync(seenLog, "");
    process.env.TS_MOCK_MODE = "repair";
    try {
      const repairRes = await adapter.run({
        jobId: "truncated-repair",
        jobType: "repair_diagrams",
        profile: { ...profile, backend },
        systemPrompt: "sys",
        userPrompt: "[]",
        workingDir: root,
        signal: new AbortController().signal,
        onLog: () => {},
      });
      expect(repairRes.truncated).toBe(true);
      expect(repairRes.outputText).toBe('[{"line":3}');
      expect(readFileSync(seenLog, "utf8").trim().split("\n")).toEqual(["high"]);
    } finally {
      delete process.env.TS_MOCK_MODE;
    }
  });

  it("marks deterministic publish validation failures non-retryable and reports exact Mermaid reasons", async () => {
    const dir = staged(
      "bad-mermaid",
      "",
      "```mermaid\nflowchart TD\n  accTitle: 测试\n  A@{ img: \"https://example.com/a.png\" }\n```",
    );
    let caught: (Error & { retryable?: boolean }) | undefined;
    try {
      await publishStagedArticle(dir, root);
    } catch (err) {
      caught = err as Error & { retryable?: boolean };
    }
    expect(caught).toBeTruthy();
    expect(caught?.retryable).toBe(false);
    expect(caught?.message).toContain("Mermaid 校验失败");
    expect(caught?.message).toContain("img/icon");
  });
});
