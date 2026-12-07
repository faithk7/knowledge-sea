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

const shared = {
  fontFamily: 'system-ui, "PingFang SC", "Microsoft YaHei", sans-serif',
  fontSize: "16px",
};
const lightPalette = {
  ...shared,
  background: "#f8fafc",
  primaryColor: "#e4f0f7", primaryTextColor: "#173245", primaryBorderColor: "#7a9db2",
  secondaryColor: "#e4f1eb", secondaryTextColor: "#193d34", secondaryBorderColor: "#7da699",
  tertiaryColor: "#f0f4f8", tertiaryTextColor: "#294357", tertiaryBorderColor: "#acbfce",
  mainBkg: "#e4f0f7", nodeBorder: "#7a9db2", clusterBkg: "#eef4f8", clusterBorder: "#c7d7e1",
  lineColor: "#526e81", textColor: "#173245", titleColor: "#173245", edgeLabelBackground: "#f8fafc",
  actorBkg: "#e4f0f7", actorBorder: "#7a9db2", actorTextColor: "#173245", actorLineColor: "#7a9db2",
  labelBoxBkgColor: "#e4f0f7", labelBoxBorderColor: "#7a9db2", labelTextColor: "#173245", loopTextColor: "#294357",
  signalColor: "#45667c", sequenceNumberColor: "#ffffff", activationBkgColor: "#d4e7f1", activationBorderColor: "#7a9db2",
  noteBkgColor: "#fff2d9", noteTextColor: "#513d21", noteBorderColor: "#b89260",
};
const darkPalette = {
  ...shared,
  background: "#131b22",
  primaryColor: "#1b2630", primaryTextColor: "#e6edf3", primaryBorderColor: "#5f8ba1",
  secondaryColor: "#1f2d36", secondaryTextColor: "#dce8ef", secondaryBorderColor: "#52798d",
  tertiaryColor: "#17222b", tertiaryTextColor: "#d3e0e8", tertiaryBorderColor: "#40596b",
  mainBkg: "#1b2630", nodeBorder: "#5f8ba1", clusterBkg: "#162129", clusterBorder: "#334959",
  lineColor: "#7bb8ce", textColor: "#e6edf3", titleColor: "#e6edf3", edgeLabelBackground: "#131b22",
  actorBkg: "#1b2630", actorBorder: "#5f8ba1", actorTextColor: "#e6edf3", actorLineColor: "#5f8ba1",
  labelBoxBkgColor: "#1b2630", labelBoxBorderColor: "#5f8ba1", labelTextColor: "#e6edf3", loopTextColor: "#b7cbda",
  signalColor: "#c4d8e2", sequenceNumberColor: "#0b1b21", activationBkgColor: "#2b4250", activationBorderColor: "#5f8ba1",
  noteBkgColor: "#2a2a1d", noteTextColor: "#eadfae", noteBorderColor: "#8a7748",
};

window.addEventListener("message", async (event) => {
  if (event.source !== window.parent || !Array.isArray(event.data?.sources)) return;
  const { sources, maxSize, theme, renderId } = event.data;
  const diagrams = [];
  if (window.mermaid) {
    mermaid.initialize({
      startOnLoad: false, securityLevel: "strict", htmlLabels: false, theme: "base",
      suppressErrorRendering: true, maxTextSize: maxSize, maxEdges: 40,
      themeVariables: theme === "dark" ? darkPalette : lightPalette,
      flowchart: { useMaxWidth: false, nodeSpacing: 38, rankSpacing: 44 },
      sequence: { useMaxWidth: false, actorMargin: 42, messageMargin: 32, mirrorActors: false },
      state: { useMaxWidth: false }, er: { useMaxWidth: false },
    });
    for (const [index, source] of sources.entries()) {
      try {
        const { svg } = await mermaid.render(`article-diagram-${renderId ?? 0}-${index}`, source);
        diagrams.push(svg);
      } catch {
        diagrams.push(null);
      }
    }
  }
  window.parent.postMessage({ renderId, diagrams }, "*");
});
