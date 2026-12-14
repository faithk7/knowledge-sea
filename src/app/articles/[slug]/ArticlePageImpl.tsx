import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArticleCard, ArticleHeader } from "../../../components/ArticleCard";
import { ArticleToc } from "../../../components/ArticleToc";
import { toMeta } from "../../../lib/meta";
import { relatedTo } from "../../../lib/recommend";
import { getSite, labelMap } from "../../../lib/site";
import { ArticleWorkbench } from "../../../components/ArticleWorkbench";
import { StickyArticleTitle } from "../../../components/StickyArticleTitle";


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
      <div className="empty-state">
        <meta httpEquiv="refresh" content={`0;url=${to}`} />
        <h1>页面已移动</h1>
        <p>
          这篇文章已移到 <Link href={to}>{to}</Link>。
        </p>
      </div>
    );
  }

  const article = articles.find((a) => a.slug === slug);
  if (!article) notFound();

  const labels = labelMap([taxonomy.tags]);
  const related = relatedTo(article, articles.map(toMeta));

  return (
    <>
      <article className={article.headings.length ? "article-with-toc" : undefined} lang={article.language === "zh" ? "zh-CN" : "en"}>
        <StickyArticleTitle key={article.slug} title={article.title} />
        <ArticleHeader article={article} labels={labels} basePath="/search/" />
        {article.headings.length > 0 && (
          <ArticleToc headings={article.headings} language={article.language} />
        )}
        <div className="article-reading">
          <ArticleWorkbench key={article.slug} starred={starredSlugs?.has(article.slug)} redirectTo="/search/" slug={article.slug} html={article.html} articleTitle={article.title} />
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
