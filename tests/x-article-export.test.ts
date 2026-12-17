import { describe, expect, it } from "vitest";
import { composeNotesMarkdown } from "../src/lib/export/notes-markdown";
import { getExportAdapter, listExportTargets } from "../src/lib/export/registry";
import { exportXArticle } from "../src/lib/export/x-article";
import type { ExportNote } from "../src/lib/export/types";

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
const LOCAL_IMAGE = "data:image/png;base64,bG9jYWwtaW1hZ2U=";

const articleMarkdown = `# X 标题

开头有 ==重点标记==、::principle[核心原则]、::warning[注意事项] 与 ::success[成功经验]，还有 [外部链接](https://example.com/reference)、[站内文章](/articles/other-article/) 和 [危险链接](javascript:alert(1))。

# 一级标题

## 二级标题

### 三级标题

#### 四级标题

\`\`\`ts
const answer: number = 42;
\`\`\`

| 名称 | 用途 |
| ---- | ---- |
| KS | 知识管理 |

\`\`\`mermaid
flowchart TD
  accTitle: 发布链路
  A[Markdown] --> B[X Articles]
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
    replies: [{ author: "assistant", body: "助手给出的解释。" }],
  };
}

describe("x-article export target registry", () => {
  it("lists and resolves the local X Articles adapter", () => {
    const descriptor = listExportTargets().find((target) => target.id === "x-article");
    expect(descriptor).toMatchObject({
      label: "X Articles",
      modes: ["copy-html", "download-html"],
      supportsNotes: true,
      requiresBrowser: true,
      writesRemote: false,
      usesCredentials: false,
    });
    expect(getExportAdapter("x-article")?.capabilities.label).toBe("X Articles");
  });
});

describe("exportXArticle", () => {
  it("produces X-ready semantic HTML, clipboard HTML, ordered media assets, plain text and audit metrics", async () => {
    const result = await exportXArticle(
      { slug: "x-article", title: "X 标题", markdown: articleMarkdown, assets: { "assets/pic.png": LOCAL_IMAGE } },
      { mermaidDiagrams: { 0: PNG } },
    );

    expect(result.title).toBe("X 标题");
    expect(result.html).not.toContain("<h1");
    expect(result.html).not.toContain("<script");
    expect(result.html).toContain("<h2>一级标题</h2>");
    expect(result.html).toContain("<h2>二级标题</h2>");
    expect(result.html).toContain("<h3>三级标题</h3>");
    expect(result.html).toContain("<h3>四级标题</h3>");
    expect(result.audit.issues).toContainEqual(expect.objectContaining({ severity: "info", code: "heading-flattened" }));

    expect(result.clipboardHtml).toContain('<a href="https://example.com/reference" target="_blank" rel="noopener noreferrer">外部链接</a>');
    expect(result.clipboardHtml).not.toContain("javascript:");
    expect(result.clipboardHtml).not.toContain('href="/articles/other-article/"');
    expect(result.clipboardHtml).toContain("站内文章");
    expect(result.audit.issues).toContainEqual(expect.objectContaining({ severity: "warning", code: "unsafe-link-stripped" }));
    expect(result.audit.issues).toContainEqual(expect.objectContaining({ severity: "info", code: "relative-link-degraded" }));

    for (const text of ["重点标记", "核心原则", "注意事项", "成功经验"]) {
      expect(result.clipboardHtml).toContain(`<strong>${text}</strong>`);
    }
    expect(result.clipboardHtml).not.toContain("==重点标记==");
    expect(result.clipboardHtml).not.toContain("::warning[");
    expect(result.clipboardHtml).not.toContain("::principle[");
    expect(result.clipboardHtml).not.toContain("::success[");

    expect(result.clipboardHtml).toContain("<pre><code>const answer: number = 42;</code></pre>");
    expect(result.clipboardHtml).not.toContain("hljs");
    expect(result.audit.codeCount).toBe(1);
    expect(result.audit.codeFallbackLanguages).toEqual([]);

    expect(result.clipboardHtml).toContain("| 名称 | 用途");
    expect(result.clipboardHtml).toContain("| KS | 知识管理");
    expect(result.clipboardHtml).not.toContain("<table");
    expect(result.audit.issues).toContainEqual(expect.objectContaining({ severity: "warning", code: "table-converted-for-x" }));
    expect(result.audit.issues).toContainEqual(expect.objectContaining({ severity: "warning", code: "raw-html-stripped" }));

    expect(result.mediaAssets.map((asset) => asset.kind)).toEqual(["mermaid", "image"]);
    expect(result.mediaAssets.map((asset) => asset.filename)).toEqual(["01-diagram-发布链路.png", "02-pic.png"]);
    expect(result.mediaAssets[0]?.dataUri).toBe(PNG);
    expect(result.mediaAssets[1]?.dataUri).toBe(LOCAL_IMAGE);
    expect(result.html).toContain(PNG);
    expect(result.html).toContain(LOCAL_IMAGE);
    expect(result.html).toContain("发布链路");
    expect(result.clipboardHtml).not.toContain("data:image/");
    expect(result.clipboardHtml).toContain("[图 1：发布链路 — 请在此处粘贴或上传 01-diagram-发布链路.png]");
    expect(result.clipboardHtml).toContain("[图 2：本地图 — 请在此处粘贴或上传 02-pic.png]");
    expect(result.audit.issues).toContainEqual(expect.objectContaining({ severity: "info", code: "x-media-manual-upload" }));

    expect(result.audit).toMatchObject({
      target: "x-article",
      mermaidCount: 1,
      mermaidFailures: 0,
      imageCount: 2,
      footnoteCount: 0,
      codeCount: 1,
      notesCount: 0,
    });
    expect(result.audit.imageBytes).toBeGreaterThan(0);
    expect(result.audit.payloadBytes).toBeGreaterThan(0);
    expect(result.audit.plainTextBytes).toBeGreaterThan(0);

    expect(result.plainText).toContain("开头有 重点标记、核心原则、注意事项 与 成功经验");
    expect(result.plainText).toContain("外部链接 (https://example.com/reference)");
    expect(result.plainText).toContain("[图 1：发布链路]");
    expect(result.plainText).toContain("[图 2：本地图]");
    expect(result.artifacts.map((artifact) => artifact.filename)).toEqual(["x-article.x-article.html", "x-article.x-article.txt"]);
  });

  it("emits a visible placeholder and error audit issue when a Mermaid block is not rasterized", async () => {
    const result = await exportXArticle({
      slug: "broken",
      title: "Broken",
      markdown: "```mermaid\nflowchart TD\n  A-->B\n```\n",
    });

    expect(result.html).toContain("Mermaid 图 1 栅格化失败");
    expect(result.clipboardHtml).toContain("Mermaid 图 1 栅格化失败");
    expect(result.audit.mermaidCount).toBe(1);
    expect(result.audit.mermaidFailures).toBe(1);
    expect(result.audit.issues).toContainEqual(expect.objectContaining({ severity: "error", code: "mermaid-rasterize-failed" }));
  });

  it("reports missing local images without emitting an unsafe broken asset", async () => {
    const result = await exportXArticle({
      slug: "missing",
      title: "Missing",
      markdown: "![缺失](./assets/missing.png)\n",
    });

    expect(result.mediaAssets).toEqual([]);
    expect(result.html).toContain("图片缺失");
    expect(result.audit.issues).toContainEqual(expect.objectContaining({ severity: "error", code: "missing-image" }));
  });

  it("composes notes end-to-end into the X Articles export", async () => {
    const notes = [noteFixture()];
    const markdown = composeNotesMarkdown("## 正文\n\n内容\n", notes, { includeReplies: true });
    const result = await exportXArticle({ slug: "notes", title: "笔记文章", markdown, notes });

    expect(result.clipboardHtml).toContain("附：笔记与问答");
    expect(result.clipboardHtml).toContain("助手给出的解释。");
    expect(result.plainText).toContain("问题笔记");
    expect(result.audit.notesCount).toBe(1);
  });
});
