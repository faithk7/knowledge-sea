import { describe, expect, it, vi } from "vitest";
import { exportWeChatMp } from "../src/lib/export/wechat-mp";
import { getProfile } from "../src/lib/harness/profiles";
import type { HarnessRequest } from "../src/lib/harness/types";
import { illustrateParagraphs, paragraphGaps, renderDiagram, renderDiagramDetailed } from "../src/lib/worker/paragraph-diagrams";

const long = "客户端向调度器提交请求。".repeat(14);
const chart = "```mermaid\nsequenceDiagram\n  accTitle: 如何提交\n  C->>S: 请求\n```";
const header = "---\nslug: test\n---\n";
const spec = { line: 3, kind: "sequence", title: "请求如何到达调度器", nodes: ["客户端", "调度器"], edges: [[0, 1, "提交"]] };
const request: HarnessRequest = {
  jobId: "j", jobType: "generate_article", profile: getProfile("deep-research-default"),
  signal: new AbortController().signal, systemPrompt: "", userPrompt: "", onLog: vi.fn(), repos: ["https://github.com/a/b"],
};

describe("paragraph-level illustration", () => {
  it("counts visible text, requires a preceding diagram and respects section boundaries", () => {
    const short = "字".repeat(149);
    expect(paragraphGaps(`**${short}**\n\n${short} 字\n\n${chart}\n\n${long}\n\n${long}`).map(g => g.line)).toEqual([3, 13]);
    expect(paragraphGaps(`${chart}\n\n## 机制：提交\n\n客户端请求入队。`)).toHaveLength(1);
    expect(paragraphGaps(`${chart}\n\n先接收再保存。\n\n失败后重试。\n\n超时后回滚。`).map(g => g.text)).toEqual(["超时后回滚。"]);
    expect(paragraphGaps(`## 机制：提交\n\n先看提交路径。\n\n${chart}\n\n${long}`)).toEqual([]);
  });

  it("exempts code, lists, quotations, comparison tables, introductions and nested references", () => {
    const table = "| 类型 | 说明 |\n| --- | --- |\n| 一 | 二 |";
    expect(paragraphGaps(`## 引言\n\n${long}\n\n## 取舍\n\n${long}\n\n${table}\n\n- ${long}\n\n> ${long}\n\n~~~ts\n${long}\n~~~\n\n## 参考来源\n\n### 仓库\n\n${long}\n\n## 发布\n\n先检查再发布。`).map(g => g.section)).toEqual(["发布"]);
    const state = "```mermaid\nstateDiagram-v2\n  accTitle: 状态\n  A --> B\n```";
    expect(paragraphGaps(`${state}\n\n${table}\n\n${long}`)).toEqual([]);
  });

  it("repairs only outstanding lines and never sends the whole article", async () => {
    const old = `## 原文\n\n${long}`;
    const source = `${header}${old}\n\n## 修改\n\n${long}\n\n## 参考来源\n\n原始引用`;
    const run = vi.fn(async (req: HarnessRequest) => {
      expect(req.jobType).toBe("repair_diagrams");
      expect(req.repos).toEqual([]);
      expect(JSON.parse(req.userPrompt)).toEqual([{ line: 7, section: "修改", text: long }]);
      return { outputText: JSON.stringify([{ ...spec, line: 1 }, { ...spec, line: 7 }]) };
    });
    const result = await illustrateParagraphs({ id: "fake", run }, request, source, old);
    expect(result).toBe(source.replace("## 修改\n\n", "## 修改\n\n```mermaid\n" + renderDiagram(spec)!.source + "\n```\n\n"));
    expect(await illustrateParagraphs({ id: "fake", run }, request, result, old)).toBe(result);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("keeps the repaired diagram before its explanation in WeChat HTML", async () => {
    const markdown = "```mermaid\n" + renderDiagram(spec)!.source + "\n```\n\n" + long;
    const { html } = await exportWeChatMp(
      { slug: "test", title: "测试", markdown, notes: [], assets: {} },
      { mermaidDiagrams: { 0: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" } },
    );
    expect(html.indexOf("<img")).toBeGreaterThanOrEqual(0);
    expect(html.indexOf(long)).toBeGreaterThan(html.indexOf("<img"));
  });

  it("exempts meta-narrative guideposts while keeping genuine technical step paragraphs", () => {
    const tsubunovaLine115 = "## 核心组件逐一拆解\n\n下面按三个子系统展开：项目语义与执行、修订与交付、接入。每个组件先说明职责和边界，再用图解释关键关系，随后给出源码证据；设计与实践 只保留能直接迁移的一条实践。";
    const zulipLine1419 = "## 关键机制与设计取舍\n\n下面四个机制最值得迁移。每个机制先给一张图，再给核心代码和边界说明；源码事实与设计推断分开写。";
    const readingHintBeforeDiagram = `## 系统全景\n\n读图时先看两条入口——MCP 的 stdio 与浏览器的本机 HTTP——如何汇入同一个语义层，再看共享 WASM 内核。\n\n${chart}`;
    const techSteps = "## 组件：Layer 与双画布\n\nNode.draw() 先 drawScene() 再 drawHit()，所以属性变化后两块像素通常一起更新。例外是拖拽或 Transformer 变换期间：shouldDrawHit() 跳过命中图，结束后再补。";
    expect(paragraphGaps(tsubunovaLine115)).toEqual([]);
    expect(paragraphGaps(zulipLine1419)).toEqual([]);
    expect(paragraphGaps(readingHintBeforeDiagram)).toEqual([]);
    expect(paragraphGaps(techSteps)).toHaveLength(1);
  });

  it("rejects malformed diagrams, sends previousError to pass 2, caps repairs, logs warning and keeps checkpoint", async () => {
    for (const invalid of [{ nodes: ["A", "B", "C"] }, { edges: [[0, 2, "提交"]] }, { nodes: ["A", "B\n```"] }, { nodes: Array.from("123456789") }]) {
      expect(renderDiagram({ ...spec, ...invalid })).toBeUndefined();
    }
    expect(renderDiagramDetailed({ ...spec, nodes: ["A", "B\n```"] })).toMatchObject({ ok: false, reason: expect.stringContaining("label_bad_char") });
    expect(renderDiagramDetailed({ ...spec, nodes: ["A", "B"], edges: [[0, 2, "提交"]] })).toMatchObject({ ok: false, reason: expect.stringContaining("edge_oob") });
    expect(renderDiagramDetailed({ ...spec, nodes: ["drawScene() / 层", "output/mcp: B"], edges: [[0, 1, "触发(a, b)：同步"]] }).ok).toBe(true);

    const logs: Array<[string, string]> = [];
    const fakeQueue = { saveRepairSource: vi.fn(), clearRepairSource: vi.fn() };
    const req: HarnessRequest = {
      ...request,
      onLog: (level, message) => logs.push([level, message]),
      draftStore: { queue: fakeQueue as never, owner: "w", fingerprint: "fp" },
    };
    const run = vi.fn()
      .mockResolvedValueOnce({ outputText: JSON.stringify([{ ...spec, line: 1, edges: [[0, 9, "提交"]] }]) })
      .mockResolvedValueOnce({ outputText: "[]" });
    const result = await illustrateParagraphs({ id: "fake", run }, req, header + long, undefined, JSON.stringify({ markdown: header + long, newTerms: [] }));
    expect(run).toHaveBeenCalledTimes(2);
    const pass2Input = JSON.parse(run.mock.calls[1]![0].userPrompt) as Array<{ previousError?: string }>;
    expect(pass2Input[0]?.previousError).toContain("edge_oob");
    expect(result).toBe(header + long);
    expect(fakeQueue.clearRepairSource).not.toHaveBeenCalled();
    expect(logs.some(([level, msg]) => level === "warn" && msg.includes("edge_oob"))).toBe(true);
    expect(logs.some(([level, msg]) => level === "warn" && msg.includes("已带警告继续发布"))).toBe(true);
  });

  it("honors explicit skip responses without wasting a second pass", async () => {
    const logs: Array<[string, string]> = [];
    const run = vi.fn(async (req: HarnessRequest) => {
      const [gap] = JSON.parse(req.userPrompt) as Array<{ line: number }>;
      return { outputText: JSON.stringify([{ line: gap!.line, skip: true, reason: "纯导览说明" }]) };
    });
    const source = header + "## 机制：测试\n\n先说明背景再列出要点。";
    const result = await illustrateParagraphs({ id: "fake", run }, { ...request, onLog: (l, m) => logs.push([l, m]) }, source);
    expect(run).toHaveBeenCalledTimes(1);
    expect(result).toBe(source);
    expect(logs.some(([l, m]) => l === "info" && m.includes("补图显式跳过") && m.includes("纯导览说明"))).toBe(true);
  });

  it("feeds previousError into pass 2 and recovers on retry", async () => {
    const run = vi.fn(async (req: HarnessRequest) => {
      const [gap] = JSON.parse(req.userPrompt) as Array<{ line: number; previousError?: string }>;
      if (!gap!.previousError) {
        return { outputText: JSON.stringify([{ ...spec, line: gap!.line, nodes: ["超长节点".repeat(8), "服务端"], edges: [[0, 1, "提交"]] }]) };
      }
      expect(gap!.previousError).toContain("label_too_long");
      return { outputText: JSON.stringify([{ ...spec, line: gap!.line }]) };
    });
    const result = await illustrateParagraphs({ id: "fake", run }, request, header + long);
    expect(run).toHaveBeenCalledTimes(2);
    expect(result).toContain("accTitle: 请求如何到达调度器");
  });

  it("batches large gap lists, salvages partial JSON, bisects at high thinking, and updates checkpoints incrementally", async () => {
    const sections = Array.from({ length: 6 }, (_, i) => `## 机制${i + 1}：模块${i + 1}\n\n第${i + 1}段先检查输入再分发执行并提交状态。`);
    const source = `${header}\n${sections.join("\n\n")}`;
    const calls: Array<{ size: number; thinking: boolean }> = [];
    const savedCheckpoints: string[] = [];
    const makeSpec = (line: number, idx: number) => ({
      line,
      kind: "sequence",
      title: `链路${idx}`,
      nodes: [`节点A${idx}`, `节点B${idx}`],
      edges: [[0, 1, `动作${idx}`]],
    });
    const run = vi.fn(async (req: HarnessRequest) => {
      const gaps = JSON.parse(req.userPrompt) as Array<{ line: number; section: string }>;
      calls.push({ size: gaps.length, thinking: req.profile.thinking });
      if (gaps.length === 4) {
        return {
          outputText: `说明：\n[${JSON.stringify(makeSpec(gaps[0]!.line, 1))},{"line":999,"kind":"seq`,
          truncated: true,
        };
      }
      if (gaps.length === 1 && req.profile.thinking && gaps[0]!.section.includes("模块2")) {
        return { outputText: "", truncated: true };
      }
      return {
        outputText: JSON.stringify(gaps.map((g) => makeSpec(g.line, g.line))),
      };
    });
    const fakeQueue = {
      saveRepairSource: vi.fn((_id: string, _owner: string, _fp: string, payload: string) => {
        savedCheckpoints.push(payload);
      }),
      clearRepairSource: vi.fn(),
    };
    const reqWithStore: HarnessRequest = {
      ...request,
      draftStore: { queue: fakeQueue as never, owner: "w", fingerprint: "fp" },
    };
    const result = await illustrateParagraphs(
      { id: "fake", run },
      reqWithStore,
      source,
      undefined,
      JSON.stringify({ markdown: source, newTerms: [{ id: "t1", label: "T1" }] }),
    );
    expect(paragraphGaps(result.split("\n---\n")[1]!)).toEqual([]);
    expect(calls).toEqual([
      { size: 4, thinking: true },
      { size: 1, thinking: true },
      { size: 1, thinking: false },
      { size: 2, thinking: true },
      { size: 2, thinking: true },
    ]);
    expect(savedCheckpoints.length).toBeGreaterThanOrEqual(4);
    const lastCheckpoint = JSON.parse(savedCheckpoints[savedCheckpoints.length - 1]!) as {
      markdown: string;
      newTerms: Array<{ id: string }>;
    };
    expect(lastCheckpoint.newTerms).toEqual([{ id: "t1", label: "T1" }]);
    expect(paragraphGaps(lastCheckpoint.markdown.split("\n---\n")[1]!)).toEqual([]);
  });
});
