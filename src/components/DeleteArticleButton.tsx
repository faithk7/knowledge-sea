"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { removeArticleFromApiCache } from "../desktop/api";

export const ARTICLE_DELETED_EVENT = "knowledge-sea:article-deleted";

export function DeleteArticleButton({
  slug,
  title,
  redirectTo,
  onDeleted,
}: {
  slug: string;
  title: string;
  redirectTo?: string;
  onDeleted?: () => void;
}) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const rootRef = useRef<HTMLSpanElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);
  const errorId = useId();

  const closeConfirmation = useCallback(() => {
    restoreFocusRef.current = true;
    setConfirming(false);
  }, []);

  useEffect(() => {
    if (!confirming && restoreFocusRef.current) {
      restoreFocusRef.current = false;
      deleteRef.current?.focus();
    }
  }, [confirming]);

  useEffect(() => {
    if (!confirming) return;
    cancelRef.current?.focus();
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) closeConfirmation();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      closeConfirmation();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [confirming, closeConfirmation]);

  if (process.env.NEXT_PUBLIC_LOCAL_SERVICE !== "1") return null;

  const cancel = closeConfirmation;

  const remove = async () => {
    setBusy(true);
    setError("");
    try {
      const response = await fetch(`/api/articles/${encodeURIComponent(slug)}/`, {
        method: "DELETE",
        headers: { "x-knowledge-sea-mutation": "1" },
      });
      if (!response.ok) {
        let message = "删除失败";
        try {
          const body = await response.json() as { error?: unknown };
          if (typeof body.error === "string" && body.error) message = body.error;
        } catch {}
        throw new Error(message);
      }
      removeArticleFromApiCache(slug);
      window.dispatchEvent(new CustomEvent(ARTICLE_DELETED_EVENT, { detail: { slug } }));
      onDeleted?.();
      if (redirectTo) router.push(redirectTo);
      if (typeof (router as { prefetch?: unknown }).prefetch === "function") router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "删除失败");
      setBusy(false);
    }
  };

  return (
    <>
      <span ref={rootRef} className={confirming ? "confirm-article" : undefined}>
        {confirming ? (
          <>
            <span>确认删除文章及关联笔记？</span>
            <button
              type="button"
              className="linklike danger"
              aria-label={`确认删除文章：${title}`}
              aria-describedby={error ? errorId : undefined}
              aria-busy={busy}
              disabled={busy}
              onClick={remove}
            >
              {busy ? "删除中…" : "确认删除"}
            </button>
            <button
              ref={cancelRef}
              type="button"
              className="linklike"
              aria-label={`取消删除文章：${title}`}
              disabled={busy}
              onClick={cancel}
            >
              取消
            </button>
          </>
        ) : (
          <button
            ref={deleteRef}
            type="button"
            className="linklike danger"
            aria-label={`删除文章：${title}`}
            aria-describedby={error ? errorId : undefined}
            aria-busy={busy}
            disabled={busy}
            onClick={() => {
              setError("");
              setConfirming(true);
            }}
          >
            删除文章…
          </button>
        )}
      </span>
      {error && <span className="error" role="alert" id={errorId}>{error}</span>}
    </>
  );
}
