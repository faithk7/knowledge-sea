import Link from "next/link";
import { useEffect, useRef } from "react";
import { HeaderArticleBackButton } from "../components/ArticleBackButton";
import { SiteNav } from "../components/SiteNav";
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

function NotFound() {
  return (
    <div className="empty-state">
      <h1>找不到这个页面</h1>
      <p>
        文章可能尚未发布或已下线。<Link href="/">浏览全部文章</Link>
      </p>
    </div>
  );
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
      <header className="site">
        <div className="header-brand">
          <Link href="/" className="brand">KS</Link>
          <HeaderArticleBackButton fallbackHref="/" />
        </div>
        <div className="header-side">
          <SiteNav />
          <ThemeToggle />
        </div>
      </header>
      <main id="main">{page}</main>
      <footer className="site">KS · 开源软件与编程 Agent 精选阅读</footer>
    </>
  );
}
