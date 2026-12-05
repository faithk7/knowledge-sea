import { StateStore } from "../lib/store/state";

export const dynamic = "force-dynamic";
export default async function HomePage() {
  const { HomePageImpl } = await import("./HomeImpl");
  return <HomePageImpl starredSlugs={new StateStore().starredSlugs()} />;
}
