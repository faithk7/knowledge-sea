import { byNewest, toMeta, type ArticleMeta } from "../meta";
import { LIMITS, type Query } from "../search";
import { ArticleStore } from "./articles";
import { StateStore } from "./state";

const norm = (s: string) => s.normalize("NFKC").toLowerCase();

export async function searchServer(
  query: Query,
  articlesStore = new ArticleStore(),
  stateStore = new StateStore(),
): Promise<{ items: ArticleMeta[]; total: number; page: number; pageCount: number }> {
  const articles = await articlesStore.listArticles();
  stateStore.ensureSearchIndex(articles);
  const starred = stateStore.starredSlugs();

  let pool = articles.filter(
    (a) =>
      query.topics.every((t) => a.topics.includes(t)) &&
      query.tags.every((t) => a.tags.includes(t)) &&
      (!query.starred || starred.has(a.slug)),
  );

  if (query.includeNotes && !query.q) {
    const annotated = new Set(stateStore.listNotes().map(note => note.slug));
    pool = pool.filter(article => annotated.has(article.slug));
  } else if (query.q) {
    const needle = norm(query.q);
    const direct = new Set(
      pool
        .filter((a) => norm(`${a.title} ${a.summary} ${a.plainText} ${a.topics.join(" ")} ${a.tags.join(" ")}`).includes(needle))
        .map((a) => a.slug),
    );
    const fts = new Set<string>();
    const noteIds: string[] = [];
    for (const hit of stateStore.ftsLookup(query.q)) {
      if (hit.entityType === "article") fts.add(hit.entityId);
      if (hit.entityType === "note" && query.includeNotes) noteIds.push(hit.entityId);
    }
    if (query.includeNotes && noteIds.length > 0) {
      for (const note of stateStore.listNotes()) if (noteIds.includes(note.id)) fts.add(note.slug);
    }
    pool = pool.filter((a) => direct.has(a.slug) || fts.has(a.slug));
  }

  const matched = pool.sort(byNewest);
  const pageCount = Math.max(1, Math.ceil(matched.length / LIMITS.pageSize));
  const page = Math.min(query.page, pageCount);
  const start = (page - 1) * LIMITS.pageSize;
  const items = matched.slice(start, start + LIMITS.pageSize).map((a) => ({
    ...toMeta(a),
    starred: starred.has(a.slug),
  }));
  return { items, total: matched.length, page, pageCount };
}
