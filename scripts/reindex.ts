import { ArticleStore } from "../src/lib/store/articles";
import { StateStore } from "../src/lib/store/state";

const articles = await new ArticleStore().listArticles();
new StateStore().syncSearchIndex(articles);
console.log(`已重建 ${articles.length} 篇文章的搜索索引`);
