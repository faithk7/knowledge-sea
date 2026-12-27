"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { ExploreView } from "../app/explore/ExploreView";
import { HeaderArticleBackButton } from "./ArticleBackButton";
import { LibraryTools } from "./LibraryTools";

const items = [
  { href: "/", label: "首页", icon: "M3 9q0-1 .9-1.8l5-4.1q1.1-.9 2.2 0l5 4.1Q17 8 17 9v6q0 2-2 2H5q-2 0-2-2ZM8 13h4" },
  { href: "/search/", label: "文章库", icon: "M3 4v12M7 4v12M11 5l3-1 3 11-3 1Z" },
  { href: "/explore/", label: "探索", icon: "M17.5 10a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0ZM13 7l-2 4-4 2 2-4Z" },
  { href: "/queue/", label: "队列", icon: "M3 5h2m4 0h8M3 10h2m4 0h8M3 15h2m4 0h8" },
];

export function SiteHeader({ fallbackHref }: { fallbackHref: string }) {
  const pathname = usePathname();
  const current = pathname.length > 1 ? pathname.replace(/\/+$/, "") : "/";
  const tagline = current === "/" ? "围绕开源软件与编程 Agent 的精选阅读" : "KS · 开源软件与编程 Agent 精选阅读";

  return (
    <header className="site">
      <div className="header-brand">
        <Link href="/" className="brand" aria-label="KS · Knowledge Sea" aria-describedby="brand-tagline">
          <svg className="brand-mark" aria-hidden="true" viewBox="0 0 36 36">
            <path d="M7 15q5.5-6 11 0t11 0M7 22q5.5-6 11 0t11 0" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" />
          </svg>
          <span>Knowledge Sea</span>
        </Link>
        <Suspense><HeaderArticleBackButton fallbackHref={fallbackHref} /></Suspense>
      </div>
      <span id="brand-tagline" className="sr-only">{tagline}</span>
      <div className="header-center">
        <SiteNav current={current} />
        <div id="article-context" />
      </div>
      <div className="header-actions">
        <div id="article-tools" role="group" aria-label="当前文章" />
        <LibraryTools />
        {process.env.NEXT_PUBLIC_LOCAL_SERVICE === "1" && <QuickCreateDialog />}
      </div>
    </header>
  );
}

function QuickCreateDialog() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [mounted, setMounted] = useState(false);
  const [notice, setNotice] = useState("");

  const show = useCallback(() => {
    const panel = dialog.current;
    if (!panel || document.querySelector("dialog[open]")) return;
    setNotice("");
    setMounted(true);
    panel.showModal();
    panel.querySelector<HTMLTextAreaElement>('textarea[name="repos"]')?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey ||
          !event.metaKey || event.ctrlKey || event.key.toLowerCase() !== "n") return;
      event.preventDefault();
      if (!event.repeat) show();
    };
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("knowledge-sea:create", show);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("knowledge-sea:create", show);
    };
  }, [show]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 3500);
    return () => clearTimeout(timer);
  }, [notice]);

  return (
    <>
      <button type="button" className="create-trigger" aria-label="新建研究任务" aria-haspopup="dialog" aria-keyshortcuts="Meta+N" onClick={show}>
        ＋<span>新建</span><kbd>⌘N</kbd>
      </button>
      <dialog
        className="quick-create"
        ref={dialog}
        aria-labelledby="quick-create-title"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          if (event.target === event.currentTarget) event.currentTarget.close();
        }}
        onKeyDown={(event) => {
          if (
            event.key !== "Escape" ||
            event.defaultPrevented ||
            event.nativeEvent.isComposing ||
            event.nativeEvent.keyCode === 229 ||
            event.metaKey ||
            event.ctrlKey ||
            event.altKey ||
            event.shiftKey
          ) return;
          event.preventDefault();
          event.stopPropagation();
          dialog.current?.close();
        }}
      >
        <div className="quick-create-content">
          <div className="quick-create-heading">
            <h2 id="quick-create-title">新建研究任务</h2>
            <button type="button" className="secondary" onClick={() => dialog.current?.close()}>关闭</button>
          </div>
          {mounted && <ExploreView onSubmitted={(message) => {
            dialog.current?.close();
            setNotice(message);
          }} />}
        </div>
      </dialog>
      <div className="quick-create-notice" role="status">{notice}</div>
    </>
  );
}

function SiteNav({ current }: { current: string }) {
  return (
    <nav className="segments" aria-label="主导航">
      {items.map(({ href, label, icon }) => {
        const normalized = href.length > 1 ? href.replace(/\/+$/, "") : href;
        const active = current === normalized || (normalized === "/" && current.startsWith("/articles/"));
        return (
          <Link key={href} href={href} aria-current={active ? "page" : undefined}>
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d={icon} /></svg>
            {label}
          </Link>
        );
      })}
    </nav>
  );
}
