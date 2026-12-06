import type { Metadata } from "next";
import { QueueView } from "./QueueView";
import { loadContent } from "../../lib/content/load";

export const metadata: Metadata = { title: "任务队列" };

export default async function QueuePage() {
  const articleTitles = process.env.NEXT_PUBLIC_LOCAL_SERVICE === "1"
    ? Object.fromEntries((await loadContent()).articles.map(({ slug, title }) => [slug, title]))
    : {};
  return (
    <>
      <h1>任务队列</h1>
      <noscript><p>查看任务队列需要启用 JavaScript。</p></noscript>
      <QueueView articleTitles={articleTitles} />
    </>
  );
}
