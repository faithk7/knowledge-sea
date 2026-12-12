"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { ExploreView } from "../app/explore/ExploreView";
import { HeaderArticleBackButton } from "./ArticleBackButton";

const items = [
  { href: "/", label: "首页" },
  { href: "/queue/", label: "队列" },
];

export function SiteHeader({ fallbackHref }: { fallbackHref: string }) {
  const pathname = usePathname();
  const current = pathname.length > 1 ? pathname.replace(/\/+$/, "") : "/";
  const tagline = current === "/" ? "围绕开源软件与编程 Agent 的精选阅读" : "KS · 开源软件与编程 Agent 精选阅读";

  return (
    <header className="site">
      <div className="header-brand">
        <Link href="/" className="brand" aria-describedby="brand-tagline">KS</Link>
        <HeaderArticleBackButton fallbackHref={fallbackHref} />
      </div>
      <span className="brand-tagline" id="brand-tagline" role="tooltip">
        <span className="sr-only">{tagline}</span>
        <span aria-hidden="true">
          {Array.from(tagline, (letter, i) => (
            <span key={i} style={{ animationDelay: `${65 + i * 38}ms` }}>{letter}</span>
          ))}
        </span>
      </span>
      <SiteNav current={current} />
      {process.env.NEXT_PUBLIC_LOCAL_SERVICE === "1" && <QuickCreateDialog />}
    </header>
  );
}

function QuickCreateDialog() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [mounted, setMounted] = useState(false);
  const [notice, setNotice] = useState("");

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey ||
          !event.metaKey || event.ctrlKey || event.key.toLowerCase() !== "n") return;
      event.preventDefault();
      const panel = dialog.current;
      if (!panel || event.repeat || panel.open) return;
      setNotice("");
      setMounted(true);
      panel.showModal();
      panel.querySelector<HTMLTextAreaElement>('textarea[name="repos"]')?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 3500);
    return () => clearTimeout(timer);
  }, [notice]);

  return (
    <>
      <dialog
        className="quick-create"
        ref={dialog}
        aria-labelledby="quick-create-title"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          if (event.target === event.currentTarget) event.currentTarget.close();
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") event.stopPropagation();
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
        const active = normalized === "/"
          ? current === "/" || current === "/search" || current.startsWith("/articles/")
          : current === normalized || current.startsWith(`${normalized}/`) || current === "/explore" || current.startsWith("/explore/");
        return (
          <Link key={href} href={href} aria-current={active ? "page" : undefined}>
            {label}
          </Link>
        );
      })}
    </nav>
  );
}
