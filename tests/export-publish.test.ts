import { DatabaseSync } from "node:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../src/lib/db";
import { composeNotesMarkdown } from "../src/lib/export/notes-markdown";
import { GET as getExportTargets } from "../src/app/api/export-targets/route.local";
import { POST as postXArticlePrepare } from "../src/app/api/articles/[slug]/export/x-article/prepare/route.local";
import { prepareWechatDocument, prepareXArticleDocument, runKuPreflight } from "../src/lib/export/server";
import { DeepSeekHarnessAdapter } from "../src/lib/harness/deepseek";
import { kuPublishSystemPrompt } from "../src/lib/harness/prompts";
import { registerHarnessAdapter } from "../src/lib/harness/registry";
import type { HarnessAdapter, HarnessRequest, HarnessResult } from "../src/lib/harness/types";
import { QueueStore } from "../src/lib/store/queue";
import { StateStore } from "../src/lib/store/state";
import { runJob } from "../src/lib/worker/runner";

function stores() {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  return { db, state: new StateStore(db), queue: new QueueStore(db) };
}

const originalRoot = resolve(process.cwd());
let root = "";

function file(path: string, content: string) {
  const full = join(root, path);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

function setupWorkspace(markdown = "## 机制\n\n正文\n") {
  file("content/taxonomy.yml", "topics:\n  - {id: agents, label: Agent}\ntags:\n  - {id: setup, label: 安装}\n");
  file("content/articles/existing/index.md", `---
slug: existing
title: 已有文章
summary: 摘要
topics: [agents]
tags: [setup]
language: zh
status: published
access: free
published_at: 2026-09-15
---

${markdown}`);
  if (!existsSync(join(root, "scripts"))) symlinkSync(join(originalRoot, "scripts"), join(root, "scripts"), "dir");
  if (!existsSync(join(root, "config"))) symlinkSync(join(originalRoot, "config"), join(root, "config"), "dir");
}

function fakeKu() {
  const path = join(root, "fake-ku");
  writeFileSync(path, `#!/usr/bin/env bash
cmd="$1"; shift || true
KU_FAKE_STATE="$(cd "$(dirname "$0")" && pwd)/fake-ku-edited"
if [ "$KU_FAKE_AUTHFAIL" = "1" ]; then echo '401 unauthorized token=super-secret'; exit 1; fi
case "$cmd" in
  query-content)
    if printf '%s ' "$@" | grep -q -- '--show-doc-info=true'; then
      doc=""
      while [ "$#" -gt 0 ]; do
        if [ "$1" = "--doc-id" ]; then doc="$2"; shift 2; else shift; fi
      done
      printf '{"result":{"docInfo":{"url":"https://ku.baidu-int.com/knowledge/space/group/repo/%s"}}}\n' "$doc"
    elif [ "$KU_FAKE_DIAGRAM" = "1" ]; then
      echo '{"result":{"content":[{"type":"title","children":[{"text":"已有文章"}]},{"type":"diagram","children":[]}]}}'
    elif [ -f "$KU_FAKE_STATE" ]; then
      echo '{"result":{"content":[{"type":"title","children":[{"text":"已有文章"}]},{"type":"block-code","language":"ts","children":[{"text":"const x = 1;"}]},{"type":"paragraph","children":[{"text":"\u00a0"}]}]}}'
    else
      echo '{"result":{"content":[{"type":"title","children":[{"text":"已有文章"}]}]}}'
    fi
    ;;
  edit-mdsl-content) touch "$KU_FAKE_STATE"; echo '{"result":{"publish":{"status":"done"}},"publish":{"status":"done"}}' ;;
  publish-doc) echo '{"result":{"status":"done"}}' ;;
  create-doc) echo '{"returnCode":200,"result":{"docGuid":"created-doc","url":"https://ku.baidu-int.com/knowledge/created-doc"}}' ;;
  upload-attachment) echo '{"result":{"attachId":"fake-attach"}}' ;;
  *) echo '{"result":{}}' ;;
esac
`);
  chmodSync(path, 0o755);
  return path;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ks-export-publish-"));
  setupWorkspace();
  process.env.KU_VERIFY_WAIT = "0";
  process.env.KU_VERIFY_RETRIES = "1";
  process.chdir(root);
});

afterEach(() => {
  registerHarnessAdapter(new DeepSeekHarnessAdapter());
  process.chdir(originalRoot);
  delete process.env.KU_VERIFY_WAIT;
  delete process.env.KU_VERIFY_RETRIES;
  delete process.env.KU_FAKE_AUTHFAIL;
  delete process.env.KU_FAKE_DIAGRAM;
  rmSync(root, { recursive: true, force: true });
});

describe("publish settings and targets", () => {
  it("applies migration 0005 and round-trips targets and normalized settings", () => {
    const { db, state } = stores();
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='article_publish_targets'").get()).toBeTruthy();
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='publish_settings'").get()).toBeTruthy();

    const target = state.upsertPublishTarget({ slug: "existing", target: "baidu-ku", remoteId: "doc1", remoteUrl: "https://ku/doc1", repoId: "repo", parentDocId: "parent", lastJobId: "job", lastPayloadHash: "hash", lastVerifiedAt: "2026-01-01T00:00:00Z" });
    expect(target.remoteId).toBe("doc1");
    expect(state.getPublishTarget("existing", "baidu-ku")?.lastPayloadHash).toBe("hash");
    expect(state.listPublishTargets("existing")).toHaveLength(1);

    state.setPublishSettings({ uuapUsername: "alice", "baidu_ku.default_repo_id": "repo1", baidu_ku: { default_parent_doc_id: "parent1", ku_bin_path: "/bin/ku" } });
    expect(state.getPublishSettings()).toEqual({ uuapUsername: "alice", kuRepoId: "repo1", kuParentDocId: "parent1", kuBinPath: "/bin/ku" });
  });

  it.each(["token", "secret", "password", "cookie", "ak", "sk", "accessKey"])("rejects secret-like publish setting key %s", (key) => {
    const { state } = stores();
    expect(() => state.setPublishSettings({ [key]: "value" })).toThrow(/敏感字段/);
    expect(() => state.setPublishSettings({ nested: { [key]: "value" } })).toThrow(/敏感字段/);
    expect(state.getPublishSettings()).toEqual({});
  });
});

describe("export markdown", () => {
  it("exposes x-article through the local export-targets API", async () => {
    const response = await getExportTargets();
    expect(response.status).toBe(200);
    const body = await response.json() as { targets: Array<Record<string, unknown>> };
    expect(body.targets).toContainEqual(expect.objectContaining({
      id: "x-article",
      label: "X Articles",
      modes: ["copy-html", "download-html"],
      supportsNotes: true,
      requiresBrowser: true,
      writesRemote: false,
      usesCredentials: false,
    }));
  });

  it("keeps quoted code snippets as fenced code blocks", () => {
    const output = composeNotesMarkdown("正文", [{ id: "n1", body: "看这段实现", quoteExact: "const answer = 42;", quoteRaw: "const answer = 42;\nconsole.log(answer);", snippetLanguage: "ts" }]);
    expect(output).toContain("```ts\nconst answer = 42;\nconsole.log(answer);\n```");
    expect(output).not.toContain("> const answer = 42;");
  });

  it("resolves article assets as data URIs and rejects path traversal", async () => {
    mkdirSync(join(root, "content/articles/existing/assets"), { recursive: true });
    writeFileSync(join(root, "content/articles/existing/assets/tiny.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
    setupWorkspace("![图](assets/tiny.png)\n\n正文\n");
    const prepared = await prepareWechatDocument("existing", root);
    expect(prepared.document.assets?.["assets/tiny.png"]).toMatch(/^data:image\/png;base64,/);
    expect(prepared.document.markdown).toContain("![图](assets/tiny.png)");

    file("content/secret.png", "secret");
    setupWorkspace("![图](assets/../../secret.png)\n");
    await expect(prepareWechatDocument("existing", root)).rejects.toThrow(/assets\//);
  });

  it("serves the x-article prepare API with document, assets and mermaid blocks", async () => {
    mkdirSync(join(root, "content/articles/existing/assets"), { recursive: true });
    writeFileSync(join(root, "content/articles/existing/assets/tiny.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
    setupWorkspace("![图](assets/tiny.png)\n\n```mermaid\ngraph TD; A-->B\n```\n");

    const direct = await prepareXArticleDocument("existing", root);
    expect(direct.document.assets?.["assets/tiny.png"]).toMatch(/^data:image\/png;base64,/);
    expect(direct.mermaidBlocks).toHaveLength(1);

    const response = await postXArticlePrepare(new Request("http://127.0.0.1/api/articles/existing/export/x-article/prepare/", {
      method: "POST",
      headers: { "content-type": "application/json", "x-knowledge-sea-mutation": "1" },
      body: JSON.stringify({ slug: "existing" }),
    }), { params: Promise.resolve({ slug: "existing" }) });
    expect(response.status).toBe(200);
    const body = await response.json() as { document: { markdown: string; assets?: Record<string, string> }; mermaidBlocks: unknown[] };
    expect(body.document.markdown).toContain("```mermaid");
    expect(body.document.assets?.["assets/tiny.png"]).toMatch(/^data:image\/png;base64,/);
    expect(body.mermaidBlocks).toHaveLength(1);
  });
});

describe("Ku preflight and publish worker", () => {
  it("embeds ku upload and Mermaid/UML diagram governance in the system prompt", () => {
    const prompt = kuPublishSystemPrompt();
    expect(prompt).toContain("ku-md-upload");
    expect(prompt).toContain("mermaid-diagram-specialist");
    for (const marker of ["classDiagram", "sequenceDiagram", "stateDiagram-v2", "erDiagram", "flowchart TD"]) {
      expect(prompt).toContain(marker);
    }
  });

  const payload = (kuBinPath: string) => ({
    slug: "existing",
    mode: "update" as const,
    docId: "doc1",
    username: "alice",
    kuBinPath,
    notes: [{ id: "n1", kind: "note", body: "补充", quoteRaw: "const x = 1;", quoteExact: "const x = 1;", snippetLanguage: "ts", replies: [] }],
  });

  it("returns structured offline preflight when ku CLI is absent", async () => {
    const { state } = stores();
    const result = await runKuPreflight(root, state, payload(join(root, "missing-ku")));
    expect(result.ok).toBe(true);
    expect(result.capabilities.python3).toBe(true);
    expect(result.capabilities.kuCli).toBe(false);
    expect(result.canPublish).toBe(false);
    expect(result.warnings?.join("\n")).toContain("未找到 ku CLI");
    expect(result.meta).toBeTruthy();
  });

  it("runs a DSH ku-publish job end-to-end with guideline and persists the target without leaking secrets", async () => {
    const { state, queue } = stores();
    const ku = fakeKu();
    let captured: HarnessRequest | null = null;
    const mockAdapter: HarnessAdapter = {
      id: "deepseek-harness",
      async run(req): Promise<HarnessResult> {
        captured = req;
        if (req.workingDir) {
          writeFileSync(join(req.workingDir, "ku-payload.md"), "<blockcode lang=\"ts\">const x = 1;</blockcode>\n", "utf8");
          writeFileSync(join(req.workingDir, "ku-meta.json"), JSON.stringify({ code_blocks: 1 }), "utf8");
        }
        return {
          outputText: JSON.stringify({
            ok: true,
            docId: "doc1",
            docUrl: "https://ku.baidu-int.com/knowledge/doc1",
            verified: true,
            verifiedCounts: { code_blocks: 1, dup_h1: 0 },
            fixesApplied: ["修复 1 处粗体隐患"],
            warnings: [],
          }),
        };
      },
    };
    registerHarnessAdapter(mockAdapter);
    const fullUrl = "https://ku.baidu-int.com/knowledge/space/group/repo/doc1";
    state.upsertPublishTarget({ slug: "existing", target: "baidu-ku", remoteId: "doc1", remoteUrl: fullUrl });

    const { job } = queue.enqueueJob({ type: "publish_baidu_ku", payload: payload(ku), profileId: "ku-publish-default" });
    const claimed = queue.claimNext("worker")!;
    await expect(runJob(claimed, queue, state)).resolves.toBe(true);
    expect(captured).not.toBeNull();
    expect(captured!.profile.id).toBe("ku-publish-default");
    expect(captured!.systemPrompt).toContain("ku-md-upload");
    expect(captured!.systemPrompt).toContain("mermaid-diagram-specialist");
    expect(captured!.systemPrompt).toContain("classDiagram");
    expect(captured!.systemPrompt).toContain("sequenceDiagram");
    expect(captured!.systemPrompt).toContain("stateDiagram-v2");
    expect(captured!.systemPrompt).toContain("1180");
    expect(captured!.userPrompt).toContain("mermaid-diagram-specialist");
    expect(captured!.userPrompt).toContain("classDiagram");
    expect(captured!.userPrompt).toContain("md_to_ku.py");
    expect(captured!.userPrompt).toContain("ku_publish_verify.py");
    expect(captured!.userPrompt).toContain(`"existingDocUrl": "${fullUrl}"`);

    const done = queue.getJob(job.id)!;
    expect(done.status).toBe("done");
    const result = JSON.parse(done.resultJson!);
    expect(result).toMatchObject({ engine: "dsh", slug: "existing", title: "已有文章", mode: "update", docId: "doc1", docUrl: fullUrl, verified: true, fixesApplied: ["修复 1 处粗体隐患"] });
    expect(result.payloadHash).toMatch(/^[a-f0-9]{64}$/);
    expect(state.getPublishTarget("existing", "baidu-ku")).toMatchObject({ remoteId: "doc1", remoteUrl: fullUrl, lastJobId: job.id, lastPayloadHash: result.payloadHash });
    expect(queue.listLogs(job.id).map((log) => log.message).join("\n")).not.toMatch(/super-secret|token=/i);
  }, 20000);

  it("hard-blocks native diagram overwrite without confirmation before invoking DSH", async () => {
    process.env.KU_FAKE_DIAGRAM = "1";
    const { state, queue } = stores();
    const ku = fakeKu();
    let dshInvoked = false;
    registerHarnessAdapter({
      id: "deepseek-harness",
      async run() {
        dshInvoked = true;
        return { outputText: "{}" };
      },
    });
    const { job } = queue.enqueueJob({ type: "publish_baidu_ku", payload: payload(ku), profileId: "ku-publish-default" });
    await expect(runJob(queue.claimNext("worker")!, queue, state)).resolves.toBe(false);
    expect(dshInvoked).toBe(false);
    const failed = queue.getJob(job.id)!;
    expect(failed.status).toBe("failed");
    expect(failed.error).toContain("原生流程图");
    expect(state.getPublishTarget("existing", "baidu-ku")).toBeNull();
  });

  it("fails permanently on ku authentication errors from DSH without leaking secrets", async () => {
    const { state, queue } = stores();
    const ku = fakeKu();
    registerHarnessAdapter({
      id: "deepseek-harness",
      async run() {
        return { outputText: JSON.stringify({ ok: false, verified: false, error: "401 unauthorized token=super-secret" }) };
      },
    });
    const { job } = queue.enqueueJob({ type: "publish_baidu_ku", payload: payload(ku), profileId: "ku-publish-default" });
    await expect(runJob(queue.claimNext("worker")!, queue, state)).resolves.toBe(false);
    const failed = queue.getJob(job.id)!;
    expect(failed.status).toBe("failed");
    expect(failed.error).toContain("ugate-auth");
    expect(failed.error).not.toContain("super-secret");
    expect(queue.listLogs(job.id).map((log) => log.message).join("\n")).not.toContain("super-secret");
  });

  it("auto-resolves UUAP username from existing local env when omitted in payload", async () => {
    const prevSandbox = process.env.SANDBOX_USERNAME;
    process.env.SANDBOX_USERNAME = "detected-user";
    try {
      const { state, queue } = stores();
      const ku = fakeKu();
      let seenPrompt = "";
      registerHarnessAdapter({
        id: "deepseek-harness",
        async run(req) {
          seenPrompt = req.userPrompt;
          return {
            outputText: JSON.stringify({
              ok: true,
              docId: "created-doc",
              docUrl: "https://ku.baidu-int.com/knowledge/created-doc",
              verified: true,
              verifiedCounts: { dup_h1: 0 },
              fixesApplied: [],
              warnings: [],
            }),
          };
        },
      });
      const { job } = queue.enqueueJob({
        type: "publish_baidu_ku",
        payload: { slug: "existing", mode: "create", title: "自动环境测试", kuBinPath: ku },
        profileId: "ku-publish-default",
      });
      await expect(runJob(queue.claimNext("worker")!, queue, state)).resolves.toBe(true);
      expect(seenPrompt).toContain("\"username\": \"detected-user\"");
      const finished = queue.getJob(job.id);
      expect(finished?.status).toBe("done");
      const result = JSON.parse(finished!.resultJson!);
      expect(result).toMatchObject({
        slug: "existing",
        title: "已有文章",
        mode: "create",
        docId: "created-doc",
        docUrl: "https://ku.baidu-int.com/knowledge/space/group/repo/created-doc",
      });
      expect(state.getPublishTarget("existing", "baidu-ku")).toMatchObject({ remoteId: "created-doc", remoteUrl: result.docUrl, lastJobId: job.id });
    } finally {
      if (prevSandbox === undefined) delete process.env.SANDBOX_USERNAME;
      else process.env.SANDBOX_USERNAME = prevSandbox;
    }
  });
});
