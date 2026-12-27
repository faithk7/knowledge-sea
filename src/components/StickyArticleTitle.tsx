"use client";

import { createPortal } from "react-dom";
import { useEffect, useRef, useState } from "react";

const FALLBACK_HEADER_BOTTOM = 76;

export function StickyArticleTitle({ title }: { title: string }) {
  const rootRef = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const progress = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const findTarget = () => root.closest("article")?.querySelector<HTMLElement>(":scope > header h1") ?? null;
    const observedTarget = findTarget();
    if (!observedTarget) return;

    const siteHeader = document.querySelector<HTMLElement>("header.site");
    setSlot(document.getElementById("article-context"));
    const article = root.closest("article")!;
    const headerBottom = () => siteHeader?.getBoundingClientRect().bottom || FALLBACK_HEADER_BOTTOM;
    const isPastTitle = () => {
      const target = findTarget();
      return target ? target.getBoundingClientRect().bottom <= headerBottom() : false;
    };
    const update = () => {
      setVisible(isPastTitle());
      const bounds = article.getBoundingClientRect();
      const top = headerBottom();
      const distance = bounds.height - window.innerHeight + top;
      const fraction = distance > 0 ? (top - bounds.top) / distance : 0;
      if (progress.current) progress.current.style.width = `${Math.min(1, Math.max(0, fraction)) * 100}%`;
    };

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
      const height = headerBottom();
      if (observer && Math.abs(observerHeight - height) < 1) return;
      observerHeight = height;
      observer?.disconnect();
      observer = new IntersectionObserver((entries) => {
        const entry = entries[entries.length - 1];
        if (!entry) return;
        setVisible(entry.isIntersecting ? false : entry.boundingClientRect.bottom <= headerBottom());
      }, { rootMargin: `-${Math.ceil(height)}px 0px 0px 0px` });
      observer.observe(observedTarget);
    };

    const measureHeader = () => {
      connectObserver();
      schedule();
    };

    measureHeader();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", measureHeader);
    window.addEventListener("hashchange", schedule);

    const resizeObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measureHeader);
    resizeObserver?.observe(article);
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
    <>
      <span hidden ref={rootRef} />
      {slot && createPortal(<>
        <div className="reading-progress" aria-hidden="true"><div ref={progress} /></div>
        <div
          className={`sticky-article-title${visible ? " visible" : ""}`}
          role="region"
          aria-label="当前文章标题"
          aria-hidden={!visible}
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
            <span className="sticky-article-title-action" aria-hidden="true">↑ 顶部</span>
          </button>
        </div>
      </>, slot)}
    </>
  );
}
