import { mermaidTitle, prepareMermaid, MERMAID_MAX_SIZE } from "../lib/content/mermaid";
import { documentTheme, THEME_CHANGE_EVENT } from "../lib/theme";

export function renderArticleDiagrams(root: HTMLElement) {
  const blocks = [...root.querySelectorAll<HTMLElement>("pre > code.language-mermaid")]
    .flatMap((code) => {
      const text = code.textContent ?? "";
      const source = prepareMermaid(text);
      return source ? [{ code, source, title: mermaidTitle(text) }] : [];
    });
  if (blocks.length === 0) return;

  const library = `${location.origin}/media/mermaid.min.js`;
  const renderer = `${location.origin}/mermaid-renderer.js`;
  let frame: HTMLIFrameElement | undefined;

  const rendered = new Map<HTMLElement, HTMLImageElement>();
  let disposed = false;
  let frameReady = false;
  let renderId = 0;
  let theme = documentTheme(window);

  const clearRendered = () => {
    for (const [code, image] of rendered) {
      code.hidden = false;
      code.parentElement?.removeAttribute("tabindex");
      image.remove();
    }
    rendered.clear();
  };

  const createFrame = () => {
    renderId += 1;
    frame?.remove();
    clearRendered();
    frameReady = false;
    frame = document.createElement("iframe");
    frame.className = "diagram-renderer";
    frame.title = "Mermaid 图示渲染器";
    frame.setAttribute("sandbox", "allow-scripts");
    frame.setAttribute("aria-hidden", "true");
    frame.tabIndex = -1;
    frame.srcdoc = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${library} ${renderer}; style-src 'unsafe-inline'">
      <script src="${library}"></script><script src="${renderer}"></script>`;
    document.body.append(frame);
  };

  const postRender = () => {
    if (disposed || !frameReady || !frame?.contentWindow) return;
    renderId += 1;
    frame.contentWindow.postMessage({
      sources: blocks.map(({ source }) => source),
      maxSize: MERMAID_MAX_SIZE,
      theme,
      renderId,
    }, "*");
  };

  const receive = async (event: MessageEvent) => {
    if (!frame || event.source !== frame.contentWindow || event.origin !== "null") return;
    const data = event.data as { type?: unknown; renderId?: unknown; diagrams?: unknown };
    if (data.type === "mermaid-renderer-ready") {
      frameReady = true;
      postRender();
      return;
    }
    if (data.renderId !== renderId || !Array.isArray(data.diagrams)) return;
    const batch = renderId;
    for (const [index, { code, title }] of blocks.entries()) {
      const svg: unknown = data.diagrams[index];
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
      if (disposed || batch !== renderId || !frame.isConnected || !code.isConnected) return;
      const previous = rendered.get(code);
      if (previous) previous.replaceWith(image);
      else code.after(image);
      rendered.set(code, image);
      code.hidden = true;
      const pre = code.parentElement!;
      if (pre.scrollWidth > pre.clientWidth) pre.tabIndex = 0;
    }
  };

  const themeChanged = () => {
    const next = documentTheme(window);
    if (next === theme) return;
    theme = next;
    createFrame();
  };

  const media = window.matchMedia?.("(prefers-color-scheme: dark)");
  const observer = new MutationObserver(themeChanged);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  media?.addEventListener?.("change", themeChanged);
  window.addEventListener("message", receive);
  window.addEventListener(THEME_CHANGE_EVENT, themeChanged);
  createFrame();

  return () => {
    disposed = true;
    observer.disconnect();
    media?.removeEventListener?.("change", themeChanged);
    window.removeEventListener("message", receive);
    window.removeEventListener(THEME_CHANGE_EVENT, themeChanged);
    frame?.remove();
    clearRendered();
  };
}
