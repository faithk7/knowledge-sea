"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { OPEN_COLLECTIONS } from "./Collections";
import { DeleteArticleButton } from "./DeleteArticleButton";

export function MoreActions({ label, children, onClose }: { label: string; children: ReactNode; onClose?: () => void }) {
  const root = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [above, setAbove] = useState(false);
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) { setOpen(false); onClose?.(); }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open, onClose]);
  return (
    <div className="more-actions" ref={root} onKeyDown={(event) => {
      if (!open || event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      onClose?.();
      root.current?.querySelector("button")?.focus();
    }}>
      <button type="button" aria-expanded={open} aria-label={label} onClick={(event) => {
        if (open) onClose?.();
        const rect = event.currentTarget.getBoundingClientRect();
        setAbove(rect.top > window.innerHeight / 2);
        setOpen(!open);
      }}>⋯</button>
      {open && <div className={above ? "action-menu above" : "action-menu"}>{children}</div>}
    </div>
  );
}

export function ArticleMenu({ slug, title, redirectTo }: { slug: string; title: string; redirectTo?: string }) {
  const [copy, setCopy] = useState("复制链接");
  const href = `/articles/${encodeURIComponent(slug)}/`;
  const local = process.env.NEXT_PUBLIC_LOCAL_SERVICE === "1";
  return (
    <MoreActions label={`更多操作：${title}`} onClose={() => setCopy("复制链接")}>
      {!redirectTo && <Link href={href}>阅读文章</Link>}
      {local && <button type="button" aria-haspopup="dialog" onClick={() => {
        window.dispatchEvent(new CustomEvent(OPEN_COLLECTIONS, { detail: { slug, title } }));
      }}>加入合集</button>}
      {!redirectTo && local && <Link href={href + "?export=1"}>导出 / 发布</Link>}
      <button type="button" aria-live="polite" onClick={async () => {
        try {
          await navigator.clipboard.writeText(new URL(href, window.location.origin).href);
          setCopy("已复制链接");
        } catch { setCopy("复制失败，请重试"); }
      }}>{copy}</button>
      <DeleteArticleButton slug={slug} title={title} redirectTo={redirectTo} />
    </MoreActions>
  );
}
