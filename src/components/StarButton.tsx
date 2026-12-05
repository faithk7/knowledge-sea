"use client";

import { useEffect, useState } from "react";

export function StarButton({ slug, initial = false }: { slug: string; initial?: boolean }) {
  const [starred, setStarred] = useState(initial);
  const [busy, setBusy] = useState(false);
  useEffect(() => setStarred(initial), [initial]);
  if (process.env.NEXT_PUBLIC_LOCAL_SERVICE !== "1") return null;
  return (
    <button
      type="button"
      className="star"
      aria-pressed={starred}
      disabled={busy}
      onClick={async () => {
        setBusy(true);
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
          alert((error as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      {starred ? "★ 已星标" : "☆ 星标"}
    </button>
  );
}
