import type { Metadata } from "next";
import { ArticlePageImpl, articleMetadata, articleStaticParams, type ArticleParams } from "./ArticlePageImpl";

export async function generateStaticParams() { return articleStaticParams(); }
export async function generateMetadata(props: ArticleParams): Promise<Metadata> { return articleMetadata(props); }
export const dynamic = "force-dynamic";
export const dynamicParams = true;
export default async function LocalArticlePage(props: ArticleParams) {
  const { StateStore } = await import("../../../lib/store/state");
  return <ArticlePageImpl {...props} starredSlugs={new StateStore().starredSlugs()} />;
}
