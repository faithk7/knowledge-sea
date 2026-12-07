import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArticleCard } from "../../../components/ArticleCard";
import { formatDate } from "../../../lib/format";
import { toMeta } from "../../../lib/meta";
import { relatedTo } from "../../../lib/recommend";
import { getSite, labelMap } from "../../../lib/site";
import { ArticleWorkbench } from "../../../components/ArticleWorkbench";
import { StarButton } from "../../../components/StarButton";
import { DeleteArticleButton } from "../../../components/DeleteArticleButton";


export type ArticleParams = { params: Promise<{ slug: string }> };

export async function articleStaticParams() {
  const { articles, redirects } = await getSite();
  return [...articles.map((a) => a.slug), ...Object.keys(redirects)].map((slug) => ({ slug }));
}

export async function articleMetadata({ params }: ArticleParams): Promise<Metadata> {
  const { slug } = await params;
  const { articles, redirects } = await getSite();
  if (slug in redirects) return { title: "页面已移动", robots: { index: false } };
  const article = articles.find((a) => a.slug === slug);
  return article ? { title: article.title, description: article.summary } : {};
}

export async function ArticlePageImpl({ params, starredSlugs }: ArticleParams & { starredSlugs?: Set<string> }) {
  const { slug } = await params;
  const { articles, redirects, taxonomy } = await getSite();

  const target = redirects[slug];
  if (target) {
    const to = `/articles/${target}/`;
    return (
      <>
        <meta httpEquiv="refresh" content={`0;url=${to}`} />
        <h1>页面已移动</h1>
        <p>
          这篇文章已移到 <Link href={to}>{to}</Link>。
        </p>
      </>
    );
  }

  const article = articles.find((a) => a.slug === slug);
  if (!article) notFound();

  const labels = labelMap([taxonomy.topics, taxonomy.tags]);
  const related = relatedTo(article, articles.map(toMeta));

  return (
    <>
      <article className={article.headings.length ? "article-with-toc" : undefined} lang={article.language === "zh" ? "zh-CN" : "en"}>
        <header>
          <h1>{article.title}</h1>
          <p className="summary">{article.summary}</p>
          <p className="meta">
            <time dateTime={article.publishedAt}>发布于 {formatDate(article.publishedAt)}</time>
            {article.updatedAt && (
              <>
                {" · "}
                <time dateTime={article.updatedAt}>更新于 {formatDate(article.updatedAt)}</time>
              </>
            )}
          </p>
          <p className="meta">
            来源：{article.source?.origin === "generated" ? `AI 生成（${article.source.profile ?? "未知 Profile"}）` : "手动编写"}
            {article.source?.repos?.length ? <> · 仓库：{article.source.repos.map((repo) => <a key={repo} href={repo}>{repo.replace(/^https?:\/\//, "")}</a>)}</> : null}
            {article.source?.references?.length ? <> · 参考来源 {article.source.references.length} 个</> : null}
            {" · "}<StarButton slug={article.slug} initial={starredSlugs?.has(article.slug) ?? false} />
            {" · "}<DeleteArticleButton slug={article.slug} title={article.title} redirectTo="/search/" />
          </p>
          <ul className="chips" aria-label="主题与标签">
            {[
              ...article.topics.map((id) => ["topic", id] as const),
              ...article.tags.map((id) => ["tag", id] as const),
            ].map(([param, id]) => (
              <li key={`${param}:${id}`}>
                <Link href={`/search/?${param}=${encodeURIComponent(id)}`}>{labels[id] ?? id}</Link>
              </li>
            ))}
          </ul>
        </header>
        {article.headings.length > 0 && (
          <nav className="article-toc" aria-labelledby="article-toc-title">
            <p id="article-toc-title">{article.language === "zh" ? "目录" : "Contents"}</p>
            <ul>
              {article.headings.map(({ id, text, depth }) => (
                <li key={id} style={{ paddingInlineStart: `${(depth - 2) * 0.65}rem` }}>
                  <a href={`#${id}`}>{text}</a>
                </li>
              ))}
            </ul>
          </nav>
        )}
        <div className="article-reading">
          <ArticleWorkbench slug={article.slug} html={article.html} />
        </div>
      </article>

      {related.length > 0 && (
        <section className="article-related" aria-labelledby="related">
          <h2 id="related">相关阅读</h2>
          <div className="list">
            {related.map((a) => (
              <ArticleCard key={a.slug} article={{ ...a, starred: starredSlugs?.has(a.slug) ?? false }} labels={labels} />
            ))}
          </div>
        </section>
      )}
    </>
  );
}
