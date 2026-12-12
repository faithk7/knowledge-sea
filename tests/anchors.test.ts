import { describe, expect, it } from "vitest";
import { extractBlocks } from "../src/lib/content/blocks";
import { renderMarkdown, type ArticleHeading } from "../src/lib/content/markdown";
import { prepareMermaid } from "../src/lib/content/mermaid";

describe("deterministic block anchors", () => {
  it("keeps emphasis out of note anchors and preserves code, links and unknown syntax", async () => {
    const text = "队列 **状态** ==已完成==，::principle[职责分离]，::warning[过期]，::success[已恢复]。";
    const literal = "`==a==` [::warning[链接]](https://example.org) ::unknown[保留] x == y == z";
    const source = [text, literal, "```ts\n::success[示例]\n```"].join("\n\n");
    const html = await renderMarkdown(source, { articleDir: ".", lineOffset: 0, articleSlugs: new Set(), errors: [], assets: [] });
    expect(html.match(/data-emphasis="\w+"/g)).toEqual(["key", "principle", "warning", "success"].map(role => `data-emphasis="${role}"`));
    const blocks = extractBlocks(source);
    expect(blocks[0]).toEqual(extractBlocks("队列 状态 已完成，职责分离，过期，已恢复。")[0]);
    for (const block of blocks) expect(html).toContain(`data-block-id="${block.id}"`);
    for (const value of ["==a==", "::warning[链接]", "::unknown[保留]", "x == y == z", "::success[示例]"]) expect(html).toContain(value);
  });

  it("uses the same ids in markdown extraction and rendered HTML, including duplicate paragraphs", async () => {
    const markdown = "## 章节\n\n相同段落。\n\n- 列表项 **重点**\n\n相同段落。\n\n```ts\nconst x = 1\n```";
    const errors: string[] = [];
    const html = await renderMarkdown(markdown, { articleDir: process.cwd(), lineOffset: 0, articleSlugs: new Set(), errors, assets: [] });
    expect(errors).toEqual([]);
    const blocks = extractBlocks(markdown);
    for (const block of blocks) expect(html).toContain(`data-block-id="${block.id}"`);
    const duplicates = blocks.filter((b) => b.text === "相同段落。");
    expect(duplicates).toHaveLength(2);
    expect(duplicates[0]!.id).not.toBe(duplicates[1]!.id);
  });

  it("builds the outline from real section headings and links to unique rendered IDs", async () => {
    const markdown = "# 文章标题\n\n## 初始化 **API**\n\n### 事件\n\n### 事件\n\n> ## 引用标题\n\n正文[^1]。\n\n[^1]: 脚注内容。";
    const headings: ArticleHeading[] = [];
    const html = await renderMarkdown(markdown, { articleDir: process.cwd(), lineOffset: 0, articleSlugs: new Set(), errors: [], assets: [], headings });
    expect(headings).toEqual([
      { id: "section-初始化-api", text: "初始化 API", depth: 2 },
      { id: "section-事件", text: "事件", depth: 3 },
      { id: "section-事件-2", text: "事件", depth: 3 },
    ]);
    for (const { id } of headings) expect(html).toContain(`id="${id}"`);
  });

  it("preserves allowed Mermaid fences as anchored, escaped code and rejects diagram directives", async () => {
    const source = 'sequenceDiagram\n    accTitle: 请求时序\n    A->>B: 请求<br/>Observable<BaseEvent>';
    const fence = (value: string) => `\`\`\`mermaid\n${value}\n\`\`\``;
    const errors: string[] = [];
    const ctx = { articleDir: process.cwd(), lineOffset: 0, articleSlugs: new Set<string>(), errors, assets: [] };
    const html = await renderMarkdown(fence(source), ctx);
    expect(errors).toEqual([]);
    expect(html).toContain('class="language-mermaid"');
    expect(html).toContain(`data-block-id="${extractBlocks(fence(source))[0]!.id}"`);
    expect(prepareMermaid(source)).toContain("请求<br/>Observable#60;BaseEvent#62;");

    for (const blocked of [
      'mindmap\n    root\n    ::icon(fa fa-book)',
      '---\nconfig: {}\n---\n' + source,
      source + '\n%%{init: {}}%%',
      source + '\n    A->>B: <b>text</b>',
      source + '\n    A->>B: <br class="extra"/>',
      'flowchart TD\n    A --> B\n    click A "https://example.com"',
      'flowchart TD\n    A@{ img: "https://example.com/p.png" }',
    ]) await renderMarkdown(fence(blocked), ctx);
    expect(errors).toHaveLength(7);
  });
});
