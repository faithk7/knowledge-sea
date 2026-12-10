"use client";

import { useEffect, useRef, useState } from "react";
import type { ArticleHeading } from "../lib/content/markdown";

export function ArticleToc({ headings, language }: { headings: ArticleHeading[]; language: "zh" | "en" }) {
  const tocRef = useRef<HTMLElement>(null);
  const [activeId, setActiveId] = useState<string | null>(null);

  useEffect(() => {
    const targets = headings.map(({ id }) => document.getElementById(id)).filter((target) => target !== null);
    const first = targets[0];
    if (!first) return;

    let frame: number | null = null;
    const update = () => {
      frame = null;
      // Match the resting position of fragment links below the sticky header.
      const scrollPadding = parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0;
      const scrollMargin = parseFloat(getComputedStyle(first).scrollMarginTop) || 0;
      const readingLine = scrollPadding + scrollMargin + 1;
      let current: string | null = null;
      for (const target of targets) {
        if (target.getBoundingClientRect().top > readingLine) break;
        current = target.id;
      }
      const page = document.scrollingElement;
      if (page && page.scrollTop > 0 && page.scrollHeight - page.clientHeight - page.scrollTop <= 1) {
        current = targets[targets.length - 1]?.id ?? current;
      }
      setActiveId(current);
    };
    const schedule = () => {
      if (frame === null) frame = requestAnimationFrame(update);
    };

    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    const article = tocRef.current?.closest("article");
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    if (article) observer?.observe(article);
    schedule();

    return () => {
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      observer?.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [headings]);

  useEffect(() => {
    const toc = tocRef.current;
    const link = toc?.querySelector('[aria-current="location"]');
    if (!toc || !link) return;
    const top = toc.getBoundingClientRect().top + toc.clientTop;
    const bottom = top + toc.clientHeight;
    const bounds = link.getBoundingClientRect();
    if (bounds.top < top) toc.scrollTop += bounds.top - top;
    else if (bounds.bottom > bottom) toc.scrollTop += bounds.bottom - bottom;
  }, [activeId, headings]);

  return (
    <nav ref={tocRef} className="article-toc" aria-labelledby="article-toc-title">
      <p id="article-toc-title">{language === "zh" ? "目录" : "Contents"}</p>
      <ul>
        {headings.map(({ id, text, depth }) => (
          <li key={id} style={{ paddingInlineStart: `${(depth - 2) * 0.65}rem` }}>
            <a href={`#${id}`} aria-current={id === activeId ? "location" : undefined}>{text}</a>
          </li>
        ))}
      </ul>
    </nav>
  );
}
