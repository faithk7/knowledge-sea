"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";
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
    </header>
  );
}

function QuickCreateLink() {
  const link = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey ||
          !event.metaKey || event.ctrlKey || event.key.toLowerCase() !== "n") return;
      event.preventDefault();
      if (!event.repeat) link.current?.click();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <Link
      ref={link}
      href="/explore/"
      aria-keyshortcuts="Meta+N"
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
        const input = document.getElementById("research-repos");
        const panel = input?.closest<HTMLDetailsElement>(".collapsible-explore");
        if (!input || !panel) return;
        event.preventDefault();
        panel.open = true;
        input.focus();
      }}
    >
      新建任务<kbd aria-hidden="true">⌘N</kbd>
    </Link>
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
      {process.env.NEXT_PUBLIC_LOCAL_SERVICE === "1" && <QuickCreateLink />}
    </nav>
  );
}
