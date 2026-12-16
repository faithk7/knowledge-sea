import { describe, expect, it, vi } from "vitest";
import { exportWeChatMp } from "../src/lib/export/wechat-mp";
import { getProfile } from "../src/lib/harness/profiles";
import type { HarnessRequest } from "../src/lib/harness/types";
import { illustrateParagraphs, paragraphGaps, renderDiagram } from "../src/lib/worker/paragraph-diagrams";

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

  it("rejects malformed diagrams, caps repairs and stops before publication", async () => {
    for (const invalid of [{ nodes: ["A", "B", "C"] }, { edges: [[0, 2, "提交"]] }, { nodes: ["A", "B\n```"] }, { nodes: Array.from("123456789") }]) {
      expect(renderDiagram({ ...spec, ...invalid })).toBeUndefined();
    }
    const run = vi.fn().mockResolvedValueOnce({ outputText: "invalid" }).mockResolvedValue({ outputText: "[]" });
    await expect(illustrateParagraphs({ id: "fake", run }, request, header + long)).rejects.toMatchObject({ retryable: false });
    expect(run).toHaveBeenCalledTimes(2);
  });
});
