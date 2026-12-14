import { useEffect, useSyncExternalStore } from "react";

const NAVIGATION_EVENT = "knowledge-sea:navigation";
const NAVIGATION_INDEX_KEY = "__ksNavIndex";

export type DesktopLocation = {
  pathname: string;
  search: string;
  hash: string;
  refreshVersion: number;
};

let refreshVersion = 0;

function readLocation(): DesktopLocation {
  if (typeof window === "undefined") return { pathname: "/", search: "", hash: "", refreshVersion };
  return {
    pathname: window.location.pathname,
    search: window.location.search,
    hash: window.location.hash,
    refreshVersion,
  };
}

let snapshot = readLocation();

function syncSnapshot() {
  const next = readLocation();
  if (
    next.pathname !== snapshot.pathname ||
    next.search !== snapshot.search ||
    next.hash !== snapshot.hash ||
    next.refreshVersion !== snapshot.refreshVersion
  ) {
    snapshot = next;
  }
}

function emitNavigation() {
  syncSnapshot();
  window.dispatchEvent(new Event(NAVIGATION_EVENT));
}

function navigationIndex(): number {
  if (typeof window === "undefined") return 0;
  const state = window.history.state;
  if (!state || typeof state !== "object") return 0;
  const index = (state as Record<string, unknown>)[NAVIGATION_INDEX_KEY];
  return typeof index === "number" && Number.isInteger(index) && index > 0 ? index : 0;
}

export function canGoBack(): boolean {
  return navigationIndex() > 0;
}

export function navigate(url: string, { replace = false }: { replace?: boolean } = {}) {
  const target = new URL(url, window.location.href);
  const next = `${target.pathname}${target.search}${target.hash}`;
  if (!replace && target.href === window.location.href) return;
  const index = navigationIndex();
  const currentState = window.history.state && typeof window.history.state === "object" ? window.history.state : {};
  const state = { ...currentState, __ksScrollY: undefined, [NAVIGATION_INDEX_KEY]: replace ? index : index + 1 };
  if (replace) window.history.replaceState(state, "", next);
  else {
    window.history.replaceState({ ...currentState, __ksScrollY: window.scrollY }, "");
    window.history.pushState(state, "", next);
  }
  emitNavigation();
}

export function refresh() {
  refreshVersion += 1;
  emitNavigation();
}

function subscribe(callback: () => void) {
  const listener = () => {
    syncSnapshot();
    callback();
  };
  window.addEventListener("popstate", listener);
  window.addEventListener("hashchange", listener);
  window.addEventListener(NAVIGATION_EVENT, listener);
  return () => {
    window.removeEventListener("popstate", listener);
    window.removeEventListener("hashchange", listener);
    window.removeEventListener(NAVIGATION_EVENT, listener);
  };
}

function getSnapshot(): DesktopLocation {
  syncSnapshot();
  return snapshot;
}

export function useLocation(): DesktopLocation {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useRefreshVersion(): number {
  return useLocation().refreshVersion;
}

export function useScrollRestoration() {
  const { pathname, search, hash } = useLocation();
  useEffect(() => {
    const saved = window.history.state?.__ksScrollY;
    if (!saved && !hash.startsWith("#section-")) {
      window.scrollTo(0, 0);
      return;
    }
    const id = saved ? "" : decodeURIComponent(hash.slice(1));
    let cancelled = false;
    let frames = 0;
    const tick = () => {
      if (cancelled) return;
      if (saved) {
        // The queue and filtered lists may arrive after the history entry is restored.
        window.scrollTo({ top: saved, behavior: "instant" });
        if (window.scrollY >= saved - 1) return;
      } else {
        const target = document.getElementById(id);
        if (target) {
          target.scrollIntoView();
          return;
        }
      }
      frames += 1;
      if (frames < 60) requestAnimationFrame(tick);
    };
    tick();
    return () => {
      cancelled = true;
    };
  }, [pathname, search, hash]);
}
