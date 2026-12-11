import { useMemo } from "react";
import { canGoBack, navigate, refresh, useLocation } from "../router";

export function usePathname() {
  return useLocation().pathname;
}

export function useSearchParams() {
  const search = useLocation().search;
  return useMemo(() => new URLSearchParams(search), [search]);
}

export function useRouter() {
  return useMemo(() => ({
    push: (url: string) => navigate(url),
    replace: (url: string) => navigate(url, { replace: true }),
    refresh,
    back: () => window.history.back(),
    canGoBack,
  }), []);
}
