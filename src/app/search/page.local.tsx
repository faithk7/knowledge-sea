import type { Metadata } from "next";
export const metadata: Metadata = { title: "文章库" };
export const dynamic = "force-dynamic";
import { StateStore } from "../../lib/store/state";
import { SearchPageImpl } from "./SearchPageImpl";

export default function SearchPage() {
  return <SearchPageImpl starredSlugs={new StateStore().starredSlugs()} />;
}
