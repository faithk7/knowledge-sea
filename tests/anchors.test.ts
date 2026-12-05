import { describe, expect, it } from "vitest";
import { extractBlocks } from "../src/lib/content/blocks";
import { renderMarkdown } from "../src/lib/content/markdown";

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
});
