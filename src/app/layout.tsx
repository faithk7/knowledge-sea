import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { HeaderArticleBackButton } from "../components/ArticleBackButton";
import { SiteNav } from "../components/SiteNav";
import { ThemeToggle } from "../components/ThemeToggle";
import { INDEXING_ENABLED } from "../lib/site";
import "./globals.css";

const themeInitScript = `try{var t=localStorage.getItem("knowledge-sea-theme"),d=document.documentElement;if(t==="light"||t==="dark"){d.dataset.theme=t;d.style.colorScheme=t}else{delete d.dataset.theme;d.style.colorScheme="light dark"}}catch(e){}`;

export const metadata: Metadata = {
  title: { default: "KS", template: "%s · KS" },
  description: "围绕开源软件与编程 Agent 的精选阅读网站",
  robots: INDEXING_ENABLED ? undefined : { index: false, follow: false },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
      </head>
      <body>
        <a href="#main" className="skip">跳到正文</a>
        <header className="site">
          <div className="header-brand">
            <Link href="/" className="brand">KS</Link>
            <HeaderArticleBackButton fallbackHref="/search/" />
          </div>
          <div className="header-side">
            <SiteNav />
            <ThemeToggle />
          </div>
        </header>
        <main id="main">{children}</main>
        <footer className="site">KS · 开源软件与编程 Agent 精选阅读</footer>
      </body>
    </html>
  );
}
