import { type ArticleRepair, loadContent } from "../src/lib/content/load";

const repairs: ArticleRepair[] = [];
const content = await loadContent(process.cwd(), repairs);
for (const { file } of repairs) {
  console.warn(`发现可修复的重复 frontmatter，当前仅预览修复结果，任务执行时会备份并修复：${file}`);
}

if (content.errors.length > 0) {
  console.error(`内容校验失败（${content.errors.length} 个问题），不会发布：\n`);
  for (const e of content.errors) console.error(`  ✗ ${e}`);
  process.exit(1);
}

console.log(
  `内容校验通过：${content.articles.length} 篇公开发布，${content.unpublishedCount} 篇草稿／已归档不会发布。`,
);
