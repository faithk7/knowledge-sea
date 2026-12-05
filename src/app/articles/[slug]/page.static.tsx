import type { Metadata } from "next";
import { ArticlePageImpl, articleMetadata, articleStaticParams, type ArticleParams } from "./ArticlePageImpl";

export async function generateStaticParams() { return articleStaticParams(); }
export async function generateMetadata(props: ArticleParams): Promise<Metadata> { return articleMetadata(props); }
export const dynamicParams = false;
export default ArticlePageImpl;
