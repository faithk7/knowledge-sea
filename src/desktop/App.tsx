import NotFound from "../app/not-found";
import { useEffect, useRef } from "react";
import { SiteHeader } from "../components/SiteNav";
import { ThemeToggle } from "../components/ThemeToggle";
import "../app/globals.css";
import { invalidateApiCacheForRefresh, prefetchRoute } from "./api";
import { ArticlePage } from "./pages/ArticlePage";
import { ExplorePage } from "./pages/ExplorePage";
import { HomePage } from "./pages/HomePage";
import { QueuePage } from "./pages/QueuePage";
import { SearchPage } from "./pages/SearchPage";
import { useLocation, useScrollRestoration } from "./router";

function articleSlug(pathname: string): string | null {
  const match = /^\/articles\/([^/]+)$/.exec(pathname);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export function App() {
  useScrollRestoration();
  const { pathname, refreshVersion } = useLocation();
  invalidateApiCacheForRefresh(refreshVersion);
  const lastRefreshVersion = useRef(refreshVersion);

  useEffect(() => {
    prefetchRoute("/");
  }, []);

  useEffect(() => {
    if (lastRefreshVersion.current === refreshVersion) return;
    lastRefreshVersion.current = refreshVersion;
    prefetchRoute(pathname);
  }, [pathname, refreshVersion]);

  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  const slug = articleSlug(normalized);
  const page = normalized === "/"
    ? <HomePage />
    : slug
      ? <ArticlePage slug={slug} />
      : normalized === "/search"
        ? <SearchPage />
        : normalized === "/explore"
          ? <ExplorePage />
          : normalized === "/queue"
            ? <QueuePage />
            : <NotFound />;

  return (
    <>
      <a href="#main" className="skip">跳到正文</a>
      <SiteHeader fallbackHref="/" />
      <main id="main" tabIndex={-1}>{page}</main>
      <footer className="site"><ThemeToggle /></footer>
    </>
  );
}
