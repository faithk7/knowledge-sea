import type { Metadata } from "next";
export const metadata: Metadata = { title: "文章库" };
export const dynamic = "force-dynamic";
export { SearchPageImpl as default } from "./SearchPageImpl";
