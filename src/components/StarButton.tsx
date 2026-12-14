"use client";

import { useEffect, useId, useState } from "react";

export const STARS_UPDATED_EVENT = "knowledge-sea:stars-updated";

export async function setArticleStar(slug: string, starred: boolean) {
  const response = await fetch(`/api/articles/${encodeURIComponent(slug)}/star/`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-knowledge-sea-mutation": "1" },
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify({ starred }),
  });
  if (!response.ok) throw new Error((await response.json()).error ?? "星标失败");
}

export function StarButton({ slug, initial = false }: { slug: string; initial?: boolean }) {
  const [starred, setStarred] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const errorId = useId();
  useEffect(() => setStarred(initial), [initial]);
  if (process.env.NEXT_PUBLIC_LOCAL_SERVICE !== "1") return null;
  return (
    <>
      <button
        type="button"
        className="star"
        aria-pressed={starred}
        aria-label={starred ? "取消星标（当前已星标）" : "添加星标"}
        aria-busy={busy}
        aria-describedby={error ? errorId : undefined}
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError("");
          try {
            const next = !starred;
            await setArticleStar(slug, next);
            setStarred(next);
            window.dispatchEvent(new Event(STARS_UPDATED_EVENT));
          } catch (error) {
            setError(error instanceof Error ? error.message : "星标失败");
          } finally {
            setBusy(false);
          }
        }}
      >
        <span aria-hidden="true">{starred ? "★" : "☆"}</span>
        <span>{starred ? "已星标" : "星标"}</span>
      </button>
      {error && <span className="error" role="alert" id={errorId}>{error}</span>}
    </>
  );
}
