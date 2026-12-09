import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { extractBlocks } from "../src/lib/content/blocks";
import { loadContent } from "../src/lib/content/load";

const root = process.cwd();
const outDir = join(root, "src-tauri", "fixtures");
mkdirSync(outDir, { recursive: true });

const content = await loadContent(root);
if (content.errors.length > 0) {
  console.error("Content errors:", content.errors);
  process.exit(1);
}

const syntheticDuplicateMarkdown = [
  "## 重复段落测试",
  "",
  "相同段落。",
  "",
  "中间说明。",
  "",
  "相同段落。",
  "",
  "> 引用内的段落",
  "",
  "- 列表项一",
  "- 列表项一",
  "",
  "```ts",
  "const x = 1;",
  "```",
].join("\n");

const blockFixtures: Record<string, ReturnType<typeof extractBlocks>> = {
  "__synthetic_duplicate__": extractBlocks(syntheticDuplicateMarkdown),
};
const headingFixtures: Record<string, Array<{ id: string; text: string; depth: number }>> = {};

for (const article of content.articles) {
  blockFixtures[article.slug] = extractBlocks(article.markdown);
  headingFixtures[article.slug] = article.headings;
}

writeFileSync(join(outDir, "block-anchors.json"), `${JSON.stringify(blockFixtures, null, 2)}\n`);
writeFileSync(join(outDir, "headings.json"), `${JSON.stringify(headingFixtures, null, 2)}\n`);
writeFileSync(join(outDir, "synthetic-duplicate.md"), `${syntheticDuplicateMarkdown}\n`);
console.log(`Exported golden fixtures for ${content.articles.length} articles + synthetic duplicate case.`);
