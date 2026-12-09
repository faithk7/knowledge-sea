"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const items = [
  { href: "/", label: "首页" },
  { href: "/queue/", label: "队列" },
];

export function SiteNav() {
  const pathname = usePathname();
  const current = pathname.length > 1 ? pathname.replace(/\/+$/, "") : "/";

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
