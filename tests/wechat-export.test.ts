import { describe, expect, it } from "vitest";
import { composeNotesMarkdown } from "../src/lib/export/notes-markdown";
import { exportWeChatMp } from "../src/lib/export/wechat-mp";
import type { ExportNote } from "../src/lib/export/types";

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
const LOCAL_IMAGE = "data:image/png;base64,bG9jYWwtaW1hZ2U=";

const articleMarkdown = `# 微信标题

开头有 ==重点标记== 与 ::warning[注意事项]，还有 [外部链接](https://example.com/reference)、[站内文章](/articles/other-article/) 和 [邮箱](mailto:test@example.com)。

## 实现

\`\`\`ts
const answer: number = 42;
\`\`\`

\`\`\`weirdlang
custom syntax
\`\`\`

\`\`\`mermaid
flowchart TD
  accTitle: 发布链路
  A[Markdown] --> B[微信 HTML]
\`\`\`

![本地图](./assets/pic.png)

<script>alert("x")</script>
`;

function noteFixture(): ExportNote {
  return {
    id: "note-1",
    kind: "question",
    status: "open",
    quoteExact: "被引用的原文",
    body: "这是一条 **问题笔记**。",
    replies: [
      { author: "assistant", body: "助手给出的解释。", sources: [{ title: "内部来源", url: "https://internal.example.com" }] },
    ],
  };
}

describe("composeNotesMarkdown", () => {
  it("appends selected notes in memory and excludes assistant sources unless opted in", () => {
    const composed = composeNotesMarkdown(articleMarkdown, [noteFixture()], { includeReplies: true });
    expect(articleMarkdown).not.toContain("附：笔记与问答");
    expect(composed).toContain("## 附：笔记与问答");
    expect(composed).toContain("### 问答 1（未解决）");
    expect(composed).toContain("> 被引用的原文");
    expect(composed).toContain("助手给出的解释。");
    expect(composed).not.toContain("内部来源");

    const withSources = composeNotesMarkdown(articleMarkdown, [noteFixture()], { includeReplies: true, includeSources: true });
    expect(withSources).toContain("[内部来源](https://internal.example.com)");
  });
});

describe("exportWeChatMp", () => {
  it("produces inline-styled WeChat HTML, plain text, footnotes and audit metrics", async () => {
    const notes = [noteFixture()];
    const markdown = composeNotesMarkdown(articleMarkdown, notes, { includeReplies: true });
    const result = await exportWeChatMp(
      {
        slug: "wechat-article",
        title: "微信标题",
        markdown,
        notes,
        assets: { "assets/pic.png": LOCAL_IMAGE },
      },
      { mermaidDiagrams: { 0: PNG } },
    );

    expect(result.html).not.toContain("<h1");
    expect(result.html).not.toContain("<script");
    expect(result.html).not.toMatch(/\s(?:class|id|data-[\w-]+)=/);
    expect(result.html).toContain(">重点标记</span>");
    expect(result.html).toContain(">注意事项</span>");
    expect(result.html).not.toContain("==重点标记==");
    expect(result.html).not.toContain("::warning[");

    expect(result.html).toContain("外部链接<sup");
    expect(result.html).toContain("站内文章<sup");
    expect(result.html).toContain("邮箱");
    expect(result.html.match(/<sup/g)?.length).toBe(2);
    expect(result.html).toContain("参考链接");
    expect(result.html).toContain("<li>https://example.com/reference</li>");
    expect(result.html).toContain("<li>/articles/other-article/</li>");
    expect(result.html).not.toContain("<li>mailto:test@example.com</li>");

    expect(result.html).toContain('<span style="color:#8a2f62;">const</span>');
    expect(result.html).toContain("white-space:pre-wrap");
    expect(result.audit.codeFallbackLanguages).toEqual(["weirdlang"]);
    expect(result.audit.issues.some((issue) => issue.code === "code-language-fallback")).toBe(true);

    expect(result.html).toContain(PNG);
    expect(result.html).toContain(LOCAL_IMAGE);
    expect(result.html).toContain("发布链路");
    expect(result.audit).toMatchObject({
      mermaidCount: 1,
      mermaidFailures: 0,
      imageCount: 2,
      footnoteCount: 2,
      codeCount: 2,
      notesCount: 1,
    });
    expect(result.audit.imageBytes).toBeGreaterThan(0);
    expect(result.audit.payloadBytes).toBeGreaterThan(result.audit.plainTextBytes);

    expect(result.html).toContain("附：笔记与问答");
    expect(result.plainText).toContain("开头有 重点标记 与 注意事项");
    expect(result.plainText).toContain("参考链接\n[1] https://example.com/reference\n[2] /articles/other-article/");
    expect(result.artifacts.map((artifact) => artifact.kind)).toEqual(["html", "text"]);
  });

  it("emits a visible placeholder and preflight error when a Mermaid block is not rasterized", async () => {
    const result = await exportWeChatMp({
      slug: "broken",
      title: "Broken",
      markdown: "```mermaid\nflowchart TD\n  A-->B\n```\n",
    });

    expect(result.html).toContain("Mermaid 图 1 栅格化失败");
    expect(result.audit.mermaidCount).toBe(1);
    expect(result.audit.mermaidFailures).toBe(1);
    expect(result.audit.issues).toContainEqual(expect.objectContaining({ severity: "error", code: "mermaid-rasterize-failed" }));
  });
});
