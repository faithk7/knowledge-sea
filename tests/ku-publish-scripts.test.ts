import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const fixture = `# 示例标题

这是介绍段落。

\`\`\`mermaid
flowchart TD
  A["开始<br/>next/<subdir>"] --> B["结束"]

\`\`\`

**配置 "A&B"：**

\`\`\`json
{"path":"C:\\\\tmp","x":"<tag>"}
\`\`\`

| 名称 | 说明 |
| --- | --- |
| \`object | null\` | **粗体** 单元格。 |

表格后段落。

\`\`\`tsx
export function X() {
  return (
<div className="x">
  x
</div>
  )
}
\`\`\`

**\`危险\` 加粗**。

[资料](https://ku.baidu-int.com/knowledge/abc?t=mention&mt=doc&dt=doc)

[本地文档](./guide.md)
`;

describe("vendored Ku markdown conversion scripts", () => {
  it("applies the golden Ku formatting rules and reports preflight findings", () => {
    const dir = mkdtempSync(join(tmpdir(), "ku-publish-"));
    const input = join(dir, "input.md");
    const output = join(dir, "out.md");
    const metaPath = join(dir, "meta.json");
    writeFileSync(input, fixture, "utf8");

    const stdout = execFileSync("python3", [
      "scripts/publish/md_to_ku.py",
      "--input", input,
      "--doc-id", "DOC_ID",
      "--output", output,
      "--meta", metaPath,
      "--offline",
      "--dry",
    ], { encoding: "utf8" });

    const mdsl = readFileSync(output, "utf8");
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as {
      dropped_h1: boolean;
      mermaid_count: number;
      code_count: number;
      code_titled: number;
      spacer_count: number;
      bold_hazards: unknown[];
      jsx_line_warnings: unknown[];
      non_image_local_links: unknown[];
      tables: Array<{ converted: boolean; widths: number[] }>;
    };

    expect(stdout).toContain('"dropped_h1": true');
    expect(meta.dropped_h1).toBe(true);
    expect(mdsl).not.toMatch(/^# 示例标题/m);

    expect(meta.mermaid_count).toBe(1);
    expect(mdsl).toContain('<blockcode lang="mermaid" view="preview">');
    expect(mdsl).toContain("开始&lt;br/&gt;next/&lt;subdir>");
    const mermaidBody = mdsl.split('<blockcode lang="mermaid" view="preview">')[1]?.split("</blockcode>")[0] ?? "";
    expect(mermaidBody).not.toContain("\n\n");

    expect(meta.code_count).toBe(2);
    expect(meta.code_titled).toBe(1);
    expect(mdsl).toContain('<blockcode lang="json" title="配置 &quot;A&amp;B&quot;">');
    expect(mdsl).toContain('&lt;tag>');
    expect(mdsl).toContain('C:\\\\\\\\tmp');

    expect(meta.tables).toHaveLength(1);
    expect(meta.tables[0]?.converted).toBe(true);
    expect(meta.tables[0]?.widths.reduce((sum, width) => sum + width, 0)).toBe(1180);
    expect(mdsl).toContain("<colgroup>");
    expect(mdsl).toContain('<col width="240" />');
    expect(mdsl).toContain("<code>object | null</code>");
    expect(mdsl).not.toContain("单元格。</p>");

    expect(meta.bold_hazards).toHaveLength(1);
    expect(meta.jsx_line_warnings).toHaveLength(2);
    expect(meta.non_image_local_links).toHaveLength(1);

    expect(mdsl).toContain("这是介绍段落\n");
    expect(mdsl).not.toContain("这是介绍段落。");
    expect(meta.spacer_count).toBe(2);
    expect(mdsl.match(/&nbsp;/g)?.length).toBe(2);

    expect(mdsl).toContain("https://ku.baidu-int.com/knowledge/abc");
    expect(mdsl).not.toContain("?t=mention&mt=doc&dt=doc");
    expect(mdsl).not.toContain("[资料](https://ku.baidu-int.com");
  });
  it("exposes ku-bin on bridge subcommands and parses verified read-back counts", () => {
    const prepareHelp = execFileSync("python3", ["scripts/publish/ku_bridge.py", "prepare", "--help"], { encoding: "utf8" });
    const publishHelp = execFileSync("python3", ["scripts/publish/ku_bridge.py", "publish", "--help"], { encoding: "utf8" });
    expect(prepareHelp).toContain("--ku-bin");
    expect(publishHelp).toContain("--ku-bin");

    const parserCheck = execFileSync("python3", ["-c", `import json, sys
sys.dont_write_bytecode = True
sys.path.insert(0, "scripts/publish")
import ku_bridge
sample = "VERIFIED (attempt 1/4):\\n{\\n  \\\"title\\\": \\\"T\\\",\\n  \\\"heading\\\": 2\\n}\\n"
print(json.dumps(ku_bridge.parse_verified_counts(sample), sort_keys=True))`], { encoding: "utf8" });
    expect(JSON.parse(parserCheck)).toEqual({ title: "T", heading: 2 });

    const urlCheck = execFileSync("python3", ["-c", `import json, sys
sys.dont_write_bytecode = True
sys.path.insert(0, "scripts/publish")
import ku_bridge
payload = {"result": {"docInfo": {"url": "https://ku.baidu-int.com/knowledge/space/group/repo/doc1"}}}
print(json.dumps({
  "extracted": ku_bridge.doc_url_from_query_payload(payload, "doc1"),
  "oneSegmentRejected": ku_bridge.is_full_ku_doc_url("https://ku.baidu-int.com/knowledge/doc1", "doc1"),
  "wrongDocRejected": ku_bridge.is_full_ku_doc_url("https://ku.baidu-int.com/knowledge/space/group/repo/other", "doc1")
}, sort_keys=True))`], { encoding: "utf8" });
    expect(JSON.parse(urlCheck)).toEqual({
      extracted: "https://ku.baidu-int.com/knowledge/space/group/repo/doc1",
      oneSegmentRejected: false,
      wrongDocRejected: false,
    });
  });
});
