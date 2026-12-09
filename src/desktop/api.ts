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

export class ApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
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

export function fetchArticles(signal?: AbortSignal) {
  return apiFetch<ArticlesResponse>("/api/articles/", signal);
}

export function fetchArticle(slug: string, signal?: AbortSignal) {
  return apiFetch<ArticleResponse>(`/api/articles/${encodeURIComponent(slug)}/`, signal);
}

export function fetchTaxonomy(signal?: AbortSignal) {
  return apiFetch<TaxonomyResponse>("/api/taxonomy/", signal);
}

type ApiState<T> = { data?: T; error?: Error; loading: boolean };

export function useApi<T>(fetcher: (signal: AbortSignal) => Promise<T>, deps: readonly unknown[] = []): ApiState<T> {
  const refreshVersion = useRefreshVersion();
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const [state, setState] = useState<ApiState<T>>({ loading: true });

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setState((current) => ({ ...current, error: undefined, loading: true }));
    fetcherRef.current(controller.signal)
      .then((data) => {
        if (active) setState({ data, loading: false });
      })
      .catch((error: unknown) => {
        if (!active || controller.signal.aborted) return;
        setState({ error: error instanceof Error ? error : new Error("请求失败"), loading: false });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [refreshVersion, ...deps]);

  return state;
}
