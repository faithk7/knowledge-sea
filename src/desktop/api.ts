import { useEffect, useRef, useState } from "react";
import type { Article } from "../lib/content/load";
import type { ArticleMeta } from "../lib/meta";
import { useRefreshVersion } from "./router";

export type TaxonomyTerm = { id: string; label: string };
export type ArticlesResponse = { articles: ArticleMeta[]; redirects: Record<string, string> };
export type ArticleResponse =
  | { article: Article; related: ArticleMeta[]; starred: boolean }
  | { redirect: { from: string; to: string } };
export type TaxonomyResponse = { topics: TaxonomyTerm[]; tags: TaxonomyTerm[] };

const apiCache = new Map<string, unknown>();
const inflightRequests = new Map<string, Promise<unknown>>();
let cacheEpoch = 0;
let seenRefreshVersion = 0;

export class ApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export function getCached<T>(key: string): T | undefined {
  return apiCache.get(key) as T | undefined;
}

export function clearApiCache(prefix?: string): void {
  cacheEpoch += 1;
  if (!prefix) {
    apiCache.clear();
    inflightRequests.clear();
    return;
  }
  for (const key of Array.from(apiCache.keys())) {
    if (key.startsWith(prefix)) apiCache.delete(key);
  }
  for (const key of Array.from(inflightRequests.keys())) {
    if (key.startsWith(prefix)) inflightRequests.delete(key);
  }
}

export async function apiFetch<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, { signal });
  const data = await response.json().catch(() => null) as unknown;
  if (!response.ok) {
    const message = typeof data === "object" && data !== null && "error" in data && typeof (data as { error?: unknown }).error === "string"
      ? (data as { error: string }).error
      : `请求失败（${response.status}）`;
    throw new ApiError(message, response.status);
  }
  return data as T;
}

function abortError() {
  return new DOMException("The operation was aborted", "AbortError");
}

function withAbort<T>(request: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return request;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    request.then(
      (data) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) reject(abortError());
        else resolve(data);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function cachedGet<T>(key: string, signal?: AbortSignal): Promise<T> {
  let request = inflightRequests.get(key) as Promise<T> | undefined;
  if (!request) {
    const epoch = cacheEpoch;
    let current!: Promise<T>;
    current = apiFetch<T>(key).then((data) => {
      if (epoch === cacheEpoch && inflightRequests.get(key) === current) apiCache.set(key, data);
      return data;
    });
    request = current;
    inflightRequests.set(key, request);
    void request.finally(() => {
      if (inflightRequests.get(key) === current) inflightRequests.delete(key);
    }).catch(() => {});
  }
  // shortcut: shared local GETs finish even when one caller aborts; revisit if they become expensive.
  return withAbort(request, signal);
}

function articleKey(slug: string) {
  return `/api/articles/${encodeURIComponent(slug)}/`;
}

export function removeArticleFromApiCache(slug: string): void {
  apiCache.delete(articleKey(slug));
  inflightRequests.delete(articleKey(slug));
  inflightRequests.delete("/api/articles/");

  const articles = apiCache.get("/api/articles/") as ArticlesResponse | undefined;
  if (articles) {
    articles.articles = articles.articles.filter((article) => article.slug !== slug);
  }
  for (const [key, value] of apiCache) {
    if (!key.startsWith("/api/articles/") || key === "/api/articles/") continue;
    const response = value as { related?: ArticleMeta[] };
    if (Array.isArray(response.related)) {
      response.related = response.related.filter((item) => item.slug !== slug);
    }
  }
}

export function fetchArticles(signal?: AbortSignal) {
  return cachedGet<ArticlesResponse>("/api/articles/", signal);
}

export function fetchArticle(slug: string, signal?: AbortSignal) {
  return cachedGet<ArticleResponse>(articleKey(slug), signal);
}

export function fetchTaxonomy(signal?: AbortSignal) {
  return cachedGet<TaxonomyResponse>("/api/taxonomy/", signal);
}

export function getCachedArticlesAndTaxonomy() {
  const articles = getCached<ArticlesResponse>("/api/articles/");
  const taxonomy = getCached<TaxonomyResponse>("/api/taxonomy/");
  return articles && taxonomy ? { articles, taxonomy } : undefined;
}

export function getCachedMetaBySlug(slug: string): ArticleMeta | undefined {
  const articles = getCached<ArticlesResponse>("/api/articles/");
  return articles?.articles.find((item) => item.slug === slug);
}

export function prefetchRoute(href: string): void {
  let pathname = href;
  try {
    pathname = new URL(href, window.location.href).pathname;
  } catch {}
  const route = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  const warm = (requests: Array<Promise<unknown>>) => {
    for (const request of requests) void request.catch(() => {});
  };

  if (route === "/" || route === "/search" || route === "/queue") {
    warm([fetchArticles(), fetchTaxonomy()]);
    return;
  }

  const match = /^\/articles\/([^/]+)$/.exec(route);
  if (!match?.[1]) return;
  let slug = match[1];
  try {
    slug = decodeURIComponent(slug);
  } catch {}
  warm([fetchArticle(slug), fetchTaxonomy()]);
}

type ApiState<T> = { data?: T; error?: Error; loading: boolean };
type UseApiOptions<T> = { cacheKey?: string; initialData?: () => T | undefined };

function readInitialData<T>(options: UseApiOptions<T>): T | undefined {
  const data = options.initialData?.();
  if (data !== undefined) return data;
  return options.cacheKey ? getCached<T>(options.cacheKey) : undefined;
}

function initialState<T>(options: UseApiOptions<T>): ApiState<T> {
  const data = readInitialData(options);
  return data === undefined ? { loading: false } : { data, loading: false };
}

function sameDeps(left: readonly unknown[], right: readonly unknown[]) {
  return left.length === right.length && left.every((value, index) => Object.is(value, right[index]));
}

export function invalidateApiCacheForRefresh(refreshVersion: number) {
  if (refreshVersion === seenRefreshVersion) return;
  seenRefreshVersion = refreshVersion;
  clearApiCache();
}

export function useApi<T>(
  fetcher: (signal: AbortSignal) => Promise<T>,
  deps: readonly unknown[] = [],
  options: UseApiOptions<T> = {},
): ApiState<T> {
  const refreshVersion = useRefreshVersion();
  // Invalidation must happen before the first render reads the cache; refreshVersion makes it idempotent.
  invalidateApiCacheForRefresh(refreshVersion);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const [state, setState] = useState<ApiState<T>>(() => initialState(options));
  const [depsSnapshot, setDepsSnapshot] = useState(() => [...deps]);

  if (!sameDeps(depsSnapshot, deps)) {
    setDepsSnapshot([...deps]);
    setState(initialState(options));
  }

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    let loadingTimer: ReturnType<typeof setTimeout> | undefined;
    const stopLoadingTimer = () => {
      if (loadingTimer !== undefined) clearTimeout(loadingTimer);
      loadingTimer = undefined;
    };

    setState((current) => current.error ? { ...current, error: undefined } : current);
    if (state.data === undefined) {
      loadingTimer = setTimeout(() => {
        if (!active) return;
        setState((current) => current.data === undefined ? { ...current, loading: true } : current);
      }, 120);
    }

    fetcherRef.current(controller.signal)
      .then((data) => {
        stopLoadingTimer();
        if (active) setState({ data, loading: false });
      })
      .catch((error: unknown) => {
        stopLoadingTimer();
        if (!active || controller.signal.aborted) return;
        const failure = error instanceof Error ? error : new Error("请求失败");
        setState((current) => ({ data: current.data, error: failure, loading: false }));
      });
    return () => {
      active = false;
      stopLoadingTimer();
      controller.abort();
    };
  }, [refreshVersion, ...deps]);

  return state;
}
