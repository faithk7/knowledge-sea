// Chrome can omit layout in opaque sandboxed frames; use canvas text metrics only there.
const nativeGetBBox = SVGGraphicsElement.prototype.getBBox;
const measureCanvas = document.createElement("canvas").getContext("2d");
SVGGraphicsElement.prototype.getBBox = function getBBox() {
  const box = nativeGetBBox.call(this);
  if (box.width !== 0 || box.height !== 0 || !(this instanceof SVGTextContentElement)) return box;
  const style = getComputedStyle(this);
  const fontSize = parseFloat(style.fontSize) || 16;
  measureCanvas.font = `${style.fontWeight} ${fontSize}px ${style.fontFamily}`;
  const lines = String(this.textContent || " ").split("\n");
  let width = 1;
  for (const line of lines) width = Math.max(width, measureCanvas.measureText(line || "\u200b").width);
  const firstX = this.firstElementChild?.getAttribute("x") ?? this.getAttribute("x") ?? "0";
  const baseX = parseFloat(firstX) || 0;
  const baseY = parseFloat(this.getAttribute("y") ?? "0") || 0;
  const anchor = style.textAnchor || this.getAttribute("text-anchor") || "start";
  const x = anchor === "middle" ? baseX - width / 2 : anchor === "end" ? baseX - width : baseX;
  const ascent = fontSize * 1.15;
  return new DOMRect(x, baseY - ascent, width, fontSize * 1.4 * lines.length);
};
window.addEventListener("message", async (event) => {
  if (event.source !== window.parent || !Array.isArray(event.data?.sources)) return;
  const { sources, maxSize } = event.data;
  const diagrams = [];
  if (window.mermaid) {
    mermaid.initialize({
      startOnLoad: false, securityLevel: "strict", htmlLabels: false, theme: "base",
      suppressErrorRendering: true, maxTextSize: maxSize, maxEdges: 40,
      themeVariables: {
        fontFamily: 'system-ui, "PingFang SC", "Microsoft YaHei", sans-serif',
        fontSize: "16px",
        background: "#f8fafc",
        primaryColor: "#e4f0f7", primaryTextColor: "#173245", primaryBorderColor: "#7a9db2",
        secondaryColor: "#e4f1eb", secondaryTextColor: "#193d34", secondaryBorderColor: "#7da699",
        tertiaryColor: "#f0f4f8", tertiaryTextColor: "#294357", tertiaryBorderColor: "#acbfce",
        lineColor: "#526e81", textColor: "#173245", edgeLabelBackground: "#f8fafc",
        actorLineColor: "#7a9db2", signalColor: "#45667c", sequenceNumberColor: "#ffffff",
        noteBkgColor: "#fff2d9", noteTextColor: "#513d21", noteBorderColor: "#b89260",
      },
      flowchart: { useMaxWidth: false, nodeSpacing: 38, rankSpacing: 44 },
      sequence: { useMaxWidth: false, actorMargin: 42, messageMargin: 32, mirrorActors: false },
      state: { useMaxWidth: false }, er: { useMaxWidth: false },
    });
    for (const [index, source] of sources.entries()) {
      try {
        const { svg } = await mermaid.render(`article-diagram-${index}`, source);
        diagrams.push(svg);
      } catch {
        diagrams.push(null);
      }
    }
  }
  window.parent.postMessage(diagrams, "*");
});
