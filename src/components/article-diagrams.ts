import { mermaidTitle, prepareMermaid, MERMAID_MAX_SIZE } from "../lib/content/mermaid";
import { documentTheme, THEME_CHANGE_EVENT, type ResolvedTheme } from "../lib/theme";

function parseOpaqueRgb(color: string): [number, number, number] | null {
  const match = /^rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*[,/]\s*(\d+(?:\.\d+)?))?\s*\)$/.exec(
    color.trim(),
  );
  if (!match) return null;
  const alpha = match[4] === undefined ? 1 : Number(match[4]);
  if (Number.isNaN(alpha) || alpha < 0.5) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const linear = [r, g, b].map((channel) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

export function detectDiagramTheme(win: Window, surface?: Element | null): ResolvedTheme {
  const base = documentTheme(win);
  if (base === "dark") return "dark";
  const candidates = [surface, win.document.body, win.document.documentElement];
  for (const el of candidates) {
    if (!el) continue;
    const rgb = parseOpaqueRgb(win.getComputedStyle(el).backgroundColor);
    if (!rgb) continue;
    return relativeLuminance(rgb) < 0.35 ? "dark" : "light";
  }
  return base;
}

function openDiagram(image: HTMLImageElement, caption: string) {
  const dialog = document.createElement("dialog");
  dialog.className = "diagram-viewer";
  dialog.setAttribute("aria-label", caption);
  const bar = document.createElement("div");
  const title = document.createElement("strong");
  title.textContent = caption;
  bar.append(title);
  const viewport = document.createElement("div");
  viewport.className = "diagram-viewport";
  viewport.setAttribute("role", "region");
  viewport.tabIndex = 0;
  viewport.setAttribute("aria-label", "拖动或使用方向键平移图示");
  const full = image.cloneNode() as HTMLImageElement;
  full.removeAttribute("style");
  full.draggable = false;
  viewport.append(full);
  dialog.append(bar, viewport);
  document.body.append(dialog);

  function control(label: string, text: string, action: () => void) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "secondary";
    button.textContent = text;
    button.title = label;
    button.setAttribute("aria-label", label);
    button.onclick = action;
    bar.append(button);
    return button;
  }
  const percent = document.createElement("output");
  const minus = control("缩小", "−", () => zoom(scale / 1.25));
  bar.append(percent);
  const plus = control("放大", "+", () => zoom(scale * 1.25));
  control("适应窗口", "适应窗口", () => zoom(1));
  control("关闭图示", "×", () => dialog.close());
  let scale = 1;
  function zoom(next: number) {
    const previous = scale;
    scale = Math.min(8, Math.max(1, next));
    const ratio = scale / previous;
    const { clientWidth: w, clientHeight: h, scrollLeft: x, scrollTop: y } = viewport;
    const fit = Math.min(w / image.naturalWidth, h / image.naturalHeight);
    full.style.width = `${image.naturalWidth * fit * scale}px`;
    viewport.scrollLeft = (x + w / 2) * ratio - w / 2;
    viewport.scrollTop = (y + h / 2) * ratio - h / 2;
    percent.value = `${Math.round(scale * 100)}%`;
    minus.disabled = scale === 1;
    plus.disabled = scale === 8;
    viewport.classList.toggle("zoomed", scale > 1);
  }
  viewport.onpointerdown = (event) => {
    if (event.button !== 0 || scale === 1 || event.pointerType === "touch") return;
    viewport.setPointerCapture(event.pointerId);
    const x = event.clientX + viewport.scrollLeft;
    const y = event.clientY + viewport.scrollTop;
    viewport.onpointermove = (move) => {
      viewport.scrollLeft = x - move.clientX;
      viewport.scrollTop = y - move.clientY;
    };
  };
  viewport.onlostpointercapture = () => { viewport.onpointermove = null; };
  dialog.onkeydown = (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "+" || event.key === "=") zoom(scale * 1.25);
    else if (event.key === "-") zoom(scale / 1.25);
    else if (event.key === "0") zoom(1);
    else return;
    event.preventDefault();
  };
  const resize = new ResizeObserver(() => zoom(scale));
  dialog.onclose = () => {
    resize.disconnect();
    dialog.remove();
  };
  dialog.showModal();
  zoom(1);
  resize.observe(viewport);
  viewport.focus();
  return { dialog, full };
}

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
  const sampleSurface = blocks[0]?.code.parentElement ?? root;
  let frame: HTMLIFrameElement | undefined;

  const rendered = new Map<HTMLElement, HTMLButtonElement>();
  let viewer: ReturnType<typeof openDiagram> | undefined;
  const renderedBatch = new Map<HTMLElement, number>();
  let disposed = false;
  let frameReady = false;
  let renderId = 0;
  let theme = detectDiagramTheme(window, sampleSurface);

  const clearRendered = () => {
    viewer?.dialog.close();
    for (const [code, button] of rendered) {
      code.hidden = false;
      button.remove();
    }
    rendered.clear();
    renderedBatch.clear();
  };

  const createFrame = () => {
    renderId += 1;
    frame?.remove();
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

  const applyDiagram = async (index: number, svg: unknown, batch: number) => {
    const entry = blocks[index];
    if (!entry || typeof svg !== "string") return;
    const { code, title } = entry;
    if (renderedBatch.get(code) === batch) return;
    const image = document.createElement("img");
    image.className = "article-diagram";
    image.alt = title ? `${title}（Mermaid 图示）` : "Mermaid 图示";
    image.src = `data:image/svg+xml,${encodeURIComponent(svg)}`;
    try {
      await image.decode();
    } catch {
      return;
    }
    if (disposed || batch !== renderId || !frame?.isConnected || !code.isConnected) return;
    let button = rendered.get(code);
    if (!button) {
      const caption = `图 ${index + 1} · ${title || "Mermaid 图示"}`;
      button = document.createElement("button");
      button.type = "button";
      button.className = "diagram-open";
      button.setAttribute("aria-label", `放大查看${caption}`);
      button.setAttribute("aria-haspopup", "dialog");
      const pane = document.createElement("span");
      pane.className = "diagram-pane";
      const label = document.createElement("span");
      label.className = "diagram-caption";
      label.textContent = caption;
      button.append(pane, label);
      button.onclick = () => { viewer = openDiagram(pane.querySelector("img")!, caption); };
      code.after(button);
      rendered.set(code, button);
    }
    const pane = button.firstElementChild!;
    if (viewer?.dialog.open && viewer.full.src === pane.querySelector("img")?.src) viewer.full.src = image.src;
    image.style.width = `clamp(${image.naturalWidth * .8}px, 100%, ${image.naturalWidth}px)`;
    pane.replaceChildren(image);
    renderedBatch.set(code, batch);
    code.hidden = true;
  };

  const receive = async (event: MessageEvent) => {
    if (!frame || event.source !== frame.contentWindow || event.origin !== "null") return;
    const data = event.data as { type?: unknown; renderId?: unknown; index?: unknown; svg?: unknown; diagrams?: unknown };
    if (data.type === "mermaid-renderer-ready") {
      frameReady = true;
      postRender();
      return;
    }
    if (data.renderId !== renderId) return;
    const batch = renderId;
    if (data.type === "mermaid-diagram" && typeof data.index === "number") {
      await applyDiagram(data.index, data.svg, batch);
      return;
    }
    if (!Array.isArray(data.diagrams)) return;
    for (const [index, svg] of data.diagrams.entries()) {
      await applyDiagram(index, svg, batch);
    }
  };

  const themeChanged = () => {
    const next = detectDiagramTheme(window, sampleSurface);
    if (next === theme) return;
    theme = next;
    createFrame();
  };

  const media = window.matchMedia?.("(prefers-color-scheme: dark)");
  const observer = new MutationObserver(themeChanged);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme", "data-darkreader-scheme", "data-darkreader-mode", "class", "style"],
  });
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
