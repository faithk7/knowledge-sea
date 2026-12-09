import { repoNameFromUrl } from "./mcp";

const TIMEOUT_MS = 3000;

function githubToken(): string | null {
  const token = (process.env.GITHUB_TOKEN ?? "").trim() || (process.env.GH_TOKEN ?? "").trim();
  return token || null;
}

function requestSignal(signal: AbortSignal | undefined, controller: AbortController, timer: NodeJS.Timeout): AbortSignal {
  if (!signal) return controller.signal;
  if (signal.aborted) {
    clearTimeout(timer);
    controller.abort(signal.reason);
    return controller.signal;
  }
  signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
  return controller.signal;
}

async function fetchRepoTopics(repoName: string, token: string | null, signal?: AbortSignal): Promise<string[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("github topics timeout")), TIMEOUT_MS);
  try {
    const response = await fetch(`https://api.github.com/repos/${repoName}`, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "knowledge-sea",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      signal: requestSignal(signal, controller, timer),
    });
    if (!response.ok) return [];
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      return [];
    }
    const topics = (data as { topics?: unknown } | null)?.topics;
    return Array.isArray(topics) ? topics.filter((topic): topic is string => typeof topic === "string") : [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchGithubRepoTopics(repos: string[], signal?: AbortSignal): Promise<string[]> {
  if (repos.length === 0 || process.env.KNOWLEDGE_SEA_SKIP_GITHUB_TOPICS === "1") return [];
  const repoNames = [...new Set(repos.map(repoNameFromUrl).filter((name): name is string => Boolean(name)))];
  if (repoNames.length === 0) return [];
  const token = githubToken();
  const results = await Promise.all(repoNames.map((name) => fetchRepoTopics(name, token, signal)));
  return [...new Set(results.flat())];
}
