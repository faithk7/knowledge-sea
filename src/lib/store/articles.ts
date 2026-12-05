import { type Article, type Content, loadContent } from "../content/load";

export class ArticleStore {
  constructor(readonly root = process.cwd()) {}

  load(): Promise<Content> {
    return loadContent(this.root);
  }

  async listArticles(): Promise<Article[]> {
    const content = await this.load();
    if (content.errors.length > 0) throw new Error(`内容校验失败：\n${content.errors.join("\n")}`);
    return content.articles;
  }

  async getArticle(slug: string): Promise<Article | null> {
    return (await this.listArticles()).find((a) => a.slug === slug) ?? null;
  }
}
