import type { Metadata } from "next";
export const metadata: Metadata = { title: "文章库" };
import { SearchPageImpl } from "./SearchPageImpl";

export default function SearchPage() {
  return <SearchPageImpl />;
}
