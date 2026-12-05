import type { Metadata } from "next";
import { QueueView } from "./QueueView";

export const metadata: Metadata = { title: "任务队列" };

export default function QueuePage() {
  return (
    <>
      <h1>任务队列</h1>
      <noscript><p>查看任务队列需要启用 JavaScript。</p></noscript>
      <QueueView />
    </>
  );
}
