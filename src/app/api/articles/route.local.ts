import { jsonError } from "../../../lib/server/api";
import { ArticleStore } from "../../../lib/store/articles";
import { StateStore } from "../../../lib/store/state";

export async function GET() {
  try {
    const articles = await new ArticleStore().listArticles();
    const starred = new StateStore().starredSlugs();
    return Response.json({
      articles: articles.map(({ slug, title, tags }) => ({ slug, title, tags, starred: starred.has(slug) })),
    });
  } catch (error) { return jsonError(error); }
}
