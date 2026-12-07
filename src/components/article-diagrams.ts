import { mermaidTitle, prepareMermaid, MERMAID_MAX_SIZE } from "../lib/content/mermaid";

export function renderArticleDiagrams(root: HTMLElement) {
  const blocks = [...root.querySelectorAll<HTMLElement>("pre > code.language-mermaid")]
    .flatMap((code) => {
      const text = code.textContent ?? "";
      const source = prepareMermaid(text);
      return source ? [{ code, source, title: mermaidTitle(text) }] : [];
    });
  if (blocks.length === 0) return;

  const frame = document.createElement("iframe");
  frame.className = "diagram-renderer";
  frame.title = "Mermaid 图示渲染器";
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  const library = `${location.origin}/media/mermaid.min.js`;
  const renderer = `${location.origin}/mermaid-renderer.js`;
  frame.srcdoc = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${library} ${renderer}; style-src 'unsafe-inline'">
    <script src="${library}"></script><script src="${renderer}"></script>`;

  const rendered = new Map<HTMLElement, HTMLImageElement>();
  const receive = async (event: MessageEvent) => {
    if (event.source !== frame.contentWindow || event.origin !== "null" || !Array.isArray(event.data)) return;
    window.removeEventListener("message", receive);
    for (const [index, { code, title }] of blocks.entries()) {
      const svg: unknown = event.data[index];
      if (typeof svg !== "string") continue;
      const image = document.createElement("img");
      image.className = "article-diagram";
      image.alt = title ? `${title}（Mermaid 图示）` : "Mermaid 图示";
      image.src = `data:image/svg+xml,${encodeURIComponent(svg)}`;
      try {
        await image.decode();
      } catch {
        continue;
      }
      if (!frame.isConnected || !code.isConnected) return;
      code.after(image);
      code.hidden = true;
      const pre = code.parentElement!;
      if (pre.scrollWidth > pre.clientWidth) pre.tabIndex = 0;
      rendered.set(code, image);
    }
    frame.remove();
  };
  window.addEventListener("message", receive);
  frame.addEventListener("load", () => frame.contentWindow?.postMessage({
    sources: blocks.map(({ source }) => source), maxSize: MERMAID_MAX_SIZE,
  }, "*"), { once: true });
  document.body.append(frame);

  return () => {
    window.removeEventListener("message", receive);
    frame.remove();
    for (const [code, image] of rendered) {
      code.hidden = false;
      code.parentElement?.removeAttribute("tabindex");
      image.remove();
    }
  };
}
