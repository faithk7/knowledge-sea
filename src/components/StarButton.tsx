"use client";

import { useEffect, useId, useState } from "react";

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
            const response = await fetch(`/api/articles/${encodeURIComponent(slug)}/star/`, {
              method: "POST",
              headers: { "content-type": "application/json", "x-knowledge-sea-mutation": "1" },
              body: JSON.stringify({ starred: next }),
            });
            if (!response.ok) throw new Error((await response.json()).error ?? "星标失败");
            setStarred(next);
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
