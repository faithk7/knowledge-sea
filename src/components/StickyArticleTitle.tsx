"use client";

import { useEffect, useRef, useState } from "react";

const FALLBACK_HEADER_HEIGHT = 56;

export function StickyArticleTitle({ title }: { title: string }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [headerHeight, setHeaderHeight] = useState(0);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const findTarget = () => root.closest("article")?.querySelector<HTMLElement>(":scope > header h1") ?? null;
    const observedTarget = findTarget();
    if (!observedTarget) return;

    const siteHeader = document.querySelector<HTMLElement>("header.site");
    const measuredHeight = () => siteHeader?.getBoundingClientRect().height || FALLBACK_HEADER_HEIGHT;
    const isPastTitle = () => {
      const target = findTarget();
      return target ? target.getBoundingClientRect().bottom <= measuredHeight() : false;
    };
    const update = () => setVisible(isPastTitle());

    let frame: number | null = null;
    const schedule = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        update();
      });
    };

    let observer: IntersectionObserver | null = null;
    let observerHeight = 0;
    const connectObserver = () => {
      if (typeof IntersectionObserver === "undefined") return;
      const height = measuredHeight();
      if (observer && Math.abs(observerHeight - height) < 1) return;
      observerHeight = height;
      observer?.disconnect();
      observer = new IntersectionObserver((entries) => {
        const entry = entries[entries.length - 1];
        if (!entry) return;
        setVisible(entry.isIntersecting ? false : entry.boundingClientRect.bottom <= measuredHeight());
      }, { rootMargin: `-${Math.ceil(height)}px 0px 0px 0px` });
      observer.observe(observedTarget);
    };

    const measureHeader = () => {
      const height = siteHeader?.getBoundingClientRect().height ?? 0;
      setHeaderHeight(height);
      connectObserver();
      schedule();
    };

    measureHeader();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", measureHeader);
    window.addEventListener("hashchange", schedule);

    const resizeObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measureHeader);
    if (siteHeader) resizeObserver?.observe(siteHeader);

    return () => {
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", measureHeader);
      window.removeEventListener("hashchange", schedule);
      resizeObserver?.disconnect();
      observer?.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [title]);

  const scrollToTop = () => {
    const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    window.scrollTo({ top: 0, behavior: reduced ? "auto" : "smooth" });
  };

  return (
    <div
      ref={rootRef}
      className={`sticky-article-title${visible ? " visible" : ""}`}
      role="region"
      aria-label="当前文章标题"
      aria-hidden={!visible}
      style={headerHeight ? { top: `${headerHeight}px` } : undefined}
    >
      <button
        type="button"
        className="sticky-article-title-button"
        tabIndex={visible ? 0 : -1}
        title={title}
        aria-label={`回到顶部：${title}`}
        onClick={scrollToTop}
      >
        <span className="sticky-article-title-text">{title}</span>
        <span className="sticky-article-title-action" aria-hidden="true">回到顶部</span>
      </button>
    </div>
  );
}
