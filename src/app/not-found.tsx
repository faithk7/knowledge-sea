import Link from "next/link";

export default function NotFound() {
  return (
    <div className="empty-state">
      <h1>找不到这个页面</h1>
      <p>文章可能尚未发布、已下线或移到了新地址。</p>
      <Link href="/">返回首页</Link>
      <Link href="/search/">浏览文章库</Link>
    </div>
  );
}
