"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { ExploreView } from "../app/explore/ExploreView";
import { HeaderArticleBackButton } from "./ArticleBackButton";
import { LibraryTools } from "./LibraryTools";

const items = [
  { href: "/", label: "首页" },
  { href: "/search/", label: "文章库" },
  { href: "/queue/", label: "队列" },
  { href: "/explore/", label: "探索" },
];

export function SiteHeader({ fallbackHref }: { fallbackHref: string }) {
  const pathname = usePathname();
  const current = pathname.length > 1 ? pathname.replace(/\/+$/, "") : "/";
  const tagline = current === "/" ? "围绕开源软件与编程 Agent 的精选阅读" : "KS · 开源软件与编程 Agent 精选阅读";

  return (
    <header className="site">
      <div className="header-brand">
        <Link href="/" className="brand" aria-describedby="brand-tagline"><span className="brand-mark" aria-hidden="true">K</span><span>KS</span></Link>
        <Suspense><HeaderArticleBackButton fallbackHref={fallbackHref} /></Suspense>
      </div>
      <span id="brand-tagline" className="sr-only">{tagline}</span>
      <div className="header-center">
        <SiteNav current={current} />
        <div id="article-context" />
      </div>
      <div className="header-actions">
        <div id="article-tools" />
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
    <nav aria-label="主导航">
      {items.map(({ href, label }) => {
        const normalized = href.length > 1 ? href.replace(/\/+$/, "") : href;
        const active = current === normalized || (normalized === "/" && current.startsWith("/articles/"));
        return (
          <Link key={href} href={href} aria-current={active ? "page" : undefined}>
            {label}
          </Link>
        );
      })}
    </nav>
  );
}
