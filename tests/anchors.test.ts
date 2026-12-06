import { describe, expect, it } from "vitest";
import { extractBlocks } from "../src/lib/content/blocks";
import { renderMarkdown } from "../src/lib/content/markdown";
import { prepareMermaid } from "../src/lib/content/mermaid";

describe("deterministic block anchors", () => {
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
      'mindmap\n    root',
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
