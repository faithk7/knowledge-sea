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

function goBack(router: RouterWithInAppHistory, fallbackHref: string, variant: "inline" | "header") {
  if (hasHistory(router)) window.history.back();
  else if (variant === "header") router.replace(fallbackHref);
  else router.push(fallbackHref);
}

function isEditableElement(el: unknown): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable) return true;
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return true;
  if (el.getAttribute("role") === "textbox") return true;
  if (el instanceof HTMLInputElement) {
    return !["button", "submit", "reset", "checkbox", "radio"].includes(el.type);
  }
  return false;
}

function getEditableTarget(target: EventTarget | null): HTMLElement | null {
  const candidate =
    !target || target === window || target === document || target === document.documentElement || target === document.body
      ? document.activeElement
      : target;
  return isEditableElement(candidate) ? candidate : null;
}

export function ArticleBackButton({ fallbackHref, variant = "inline", disabled }: { fallbackHref: string; variant?: "inline" | "header"; disabled?: boolean }) {
  const router = useRouter() as RouterWithInAppHistory;

  const button = (
    <button
      type="button"
      aria-label="返回"
      aria-keyshortcuts={variant === "header" ? "Escape" : undefined}
      title={variant === "header" ? "返回 (Esc)" : undefined}
      className={variant === "header" ? "article-back-button in-header" : "article-back-button"}
      disabled={disabled}
      onClick={() => goBack(router, fallbackHref, variant)}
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
  const router = useRouter() as RouterWithInAppHistory;
  const [atStart, setAtStart] = useState(true);
  useEffect(() => {
    setAtStart(!hasHistory(router));
  }, [router, pathname, params]);

  const resolvedFallbackHref = pathname.startsWith("/articles/") ? fallbackHref : "/";
  const disabled = pathname === "/" && !params.size && atStart;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey
      ) {
        return;
      }
      if (document.querySelector("dialog[open]")) return;
      const editable = getEditableTarget(event.target);
      if (editable) {
        event.preventDefault();
        editable.blur();
        return;
      }
      if (disabled) return;
      event.preventDefault();
      goBack(router, resolvedFallbackHref, "header");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [disabled, resolvedFallbackHref, router]);

  return (
    <>
      <span className="header-brand-sep" aria-hidden="true" />
      <ArticleBackButton
        fallbackHref={resolvedFallbackHref}
        variant="header"
        disabled={disabled}
      />
    </>
  );
}
