import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { type Article, type Content, loadContent } from "../content/load";
import { frontMatterSchema, ID_RE } from "../content/schema";
import { fatalContentErrors } from "./publish";

export class ArticleStore {
  constructor(readonly root = process.cwd()) {}

  load(): Promise<Content> {
    return loadContent(this.root);
  }

  async listArticles(): Promise<Article[]> {
    const content = await this.load();
    const fatalErrors = fatalContentErrors(content.errors);
    if (fatalErrors.length > 0) throw new Error(`内容校验失败：\n${fatalErrors.join("\n")}`);
    return content.articles;
  }

  async getArticle(slug: string): Promise<Article | null> {
    return (await this.listArticles()).find((a) => a.slug === slug) ?? null;
  }

  hasPublishedArticle(slug: string): boolean {
    if (!ID_RE.test(slug)) return false;
    const file = join(this.root, "content", "articles", slug, "index.md");
    if (!existsSync(file)) return false;
    try {
      const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(readFileSync(file, "utf8"));
      if (!match?.[1]) return false;
      const parsed = frontMatterSchema.safeParse(parseYaml(match[1]));
      return parsed.success && parsed.data.slug === slug && parsed.data.status === "published" &&
        parsed.data.access === "free" && parsed.data.published_at != null;
    } catch {
      return false;
    }
  }
}
