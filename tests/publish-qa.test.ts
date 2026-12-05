import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import type { Article } from "../src/lib/content/load";
import { DeepSeekHarnessAdapter, buildDshPatchYaml } from "../src/lib/harness/deepseek";
import { callMcpTool } from "../src/lib/harness/mcp";
import { getProfile } from "../src/lib/harness/profiles";
import { buildQuestionContext } from "../src/lib/qa/context";
import { publishStagedArticle } from "../src/lib/store/publish";
import type { Note } from "../src/lib/store/types";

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
});

describe("question context packing", () => {
  it("always keeps the user question and thread while prioritizing metadata and anchor text", () => {
    const longQuestion = "这是一个必须完整保留的问题？".repeat(20);
    const article: Article = {
      slug: "a", title: "标题", summary: "摘要", topics: ["agents"], tags: ["setup"], language: "zh", publishedAt: "", recommended: false,
      related: [], updatedAt: null, html: "", markdown: "## 机制\n\n锚定内容\n\n" + "正文".repeat(1500), plainText: "",
      source: { origin: "generated", repos: ["https://github.com/org/repo"], references: [] },
    };
    const note: Note = {
      id: "n", slug: "a", kind: "question", status: "open", blockId: null, quoteExact: "锚定内容", quotePrefix: null, quoteSuffix: null,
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
    expect(profile.model).toBe("DeepSeek-V4.1-Flash-内部");

    const patch = parseYaml(buildDshPatchYaml(profile.backend as Extract<typeof profile.backend, { type: "dsh" }>, profile.model, true)) as Array<{ id: string }>;
    expect(patch.map((e) => e.id)).toEqual(["credentials", "agent-default-model", "llm-pi-ai"]);

    process.env.KNOWLEDGE_SEA_BACKEND = "oneapi-http";
    process.env.KNOWLEDGE_SEA_MODEL = "DeepSeek-V4.1-Flash";
    const overridden = getProfile("deep-research-default");
    expect(overridden.backend.type).toBe("openai-compatible");
    expect(overridden.model).toBe("DeepSeek-V4.1-Flash");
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
    expect(sentBody.model).toBe("DeepSeek-V4.1-Flash-内部");
    expect(sentBody.thinking).toBeUndefined();
    expect(sentBody.tools).toBeUndefined();
  });
});
