"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";

type NavigationEntriesApi = {
  currentEntry?: { index: number } | null;
  entries?: () => Array<{ url: string | null }>;
};

function sameOrigin(url: string | null): boolean {
  if (!url) return false;
  try {
    return new URL(url).origin === window.location.origin;
  } catch {
    return false;
  }
}

function navigationApiHasPreviousInAppEntry(): boolean | null {
  const navigation = (window as Window & { navigation?: NavigationEntriesApi }).navigation;
  if (!navigation?.entries || !navigation.currentEntry || navigation.currentEntry.index < 0) return null;
  return sameOrigin(navigation.entries()[navigation.currentEntry.index - 1]?.url ?? null);
}

function hasWebInAppHistory(): boolean {
  const navigationApiAnswer = navigationApiHasPreviousInAppEntry();
  if (navigationApiAnswer !== null) return navigationApiAnswer;
  if (window.history.length <= 1) return false;
  if (document.referrer && sameOrigin(document.referrer)) return true;
  const state = window.history.state;
  // shortcut: in browsers without the Navigation API, history.length can include external entries; upgrade when support is universal.
  return Boolean(state && typeof state === "object" && (state as { __NA?: unknown }).__NA === true);
}

type RouterWithInAppHistory = ReturnType<typeof useRouter> & { canGoBack?: () => boolean };

function hasHistory(router: RouterWithInAppHistory) {
  return router.canGoBack?.() ?? hasWebInAppHistory();
}

export function ArticleBackButton({ fallbackHref, variant = "inline", disabled }: { fallbackHref: string; variant?: "inline" | "header"; disabled?: boolean }) {
  const router = useRouter() as RouterWithInAppHistory;
  const goBack = () => {
    if (hasHistory(router)) window.history.back();
    else if (variant === "header") router.replace(fallbackHref);
    else router.push(fallbackHref);
  };

  const button = (
    <button
      type="button"
      aria-label="返回"
      className={variant === "header" ? "article-back-button in-header" : "article-back-button"}
      disabled={disabled}
      onClick={goBack}
    >
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M10.25 3.25 5.5 8l4.75 4.75" />
      </svg>
      <span>返回</span>
    </button>
  );

  if (variant === "header") return button;

  return <div className="article-back-bar">{button}</div>;
}

export function HeaderArticleBackButton({ fallbackHref }: { fallbackHref: string }) {
  const pathname = usePathname();
  const params = useSearchParams();
  const router = useRouter();
  const [atStart, setAtStart] = useState(true);
  useEffect(() => {
    setAtStart(!hasHistory(router));
  }, [router, pathname, params]);

  return (
    <>
      <span className="header-brand-sep" aria-hidden="true" />
      <ArticleBackButton
        fallbackHref={pathname.startsWith("/articles/") ? fallbackHref : "/"}
        variant="header"
        disabled={pathname === "/" && !params.size && atStart}
      />
    </>
  );
}
