function postRendererReady(win) {
  win.setTimeout(() => win.parent.postMessage({ type: "mermaid-renderer-ready" }, "*"), 0);
}

const semanticRoles = {
  entry: {
    light: ["#e0f2fe", "#0284c7", "#0c4a6e"],
    dark: ["#0c3548", "#38bdf8", "#e0f2fe"],
  },
  core: {
    light: ["#eef2ff", "#4f46e5", "#312e81"],
    dark: ["#252a54", "#818cf8", "#e0e7ff"],
  },
  store: {
    light: ["#fef3c7", "#b45309", "#78350f"],
    dark: ["#3f2d12", "#f59e0b", "#fde68a"],
  },
  external: {
    light: ["#f3e8ff", "#7c3aed", "#3b0764"],
    dark: ["#32184d", "#c084fc", "#f3e8ff"],
  },
  async: {
    light: ["#e2e8f0", "#475569", "#0f172a"],
    dark: ["#243344", "#94a3b8", "#e2e8f0"],
  },
  ok: {
    light: ["#d1fae5", "#059669", "#064e3b"],
    dark: ["#0d352b", "#34d399", "#d1fae5"],
  },
  warn: {
    light: ["#ffedd5", "#ea580c", "#7c2d12"],
    dark: ["#43240f", "#fb923c", "#ffedd5"],
  },
  danger: {
    light: ["#fee2e2", "#dc2626", "#7f1d1d"],
    dark: ["#451b1e", "#f87171", "#fee2e2"],
  },
};

function semanticClassDefs(source, theme) {
  const mode = theme === "dark" ? "dark" : "light";
  return Object.entries(semanticRoles)
    .filter(([role]) => new RegExp(String.raw`:::\s*${role}\b|(?:^|\n)\s*class\s+[^\n]*\b${role}\b`, "m").test(source))
    .map(([role, palettes]) => {
      const [fill, stroke, color] = palettes[mode];
      const width = role === "core" ? "2.2px" : "1.7px";
      const dash = role === "external" ? ",stroke-dasharray:5 4" : "";
      return `classDef ${role} fill:${fill},stroke:${stroke},color:${color},stroke-width:${width}${dash}`;
    })
    .join("\n");
}

function withSemanticClassDefs(source, theme) {
  if (!/^flowchart[ \t]+(?:TB|TD|BT|RL|LR)/.test(source)) return source;
  const definitions = semanticClassDefs(source, theme);
  return definitions ? `${source.trimEnd()}\n${definitions}\n` : source;
}

const typeAccents = {
  sequence: {
    light: { fill: "#eef2ff", stroke: "#4f46e5", text: "#312e81", activation: "#c7d2fe", note: "#fef3c7", noteStroke: "#b45309" },
    dark: { fill: "#252a54", stroke: "#818cf8", text: "#e0e7ff", activation: "#3730a3", note: "#3f2d12", noteStroke: "#f59e0b" },
  },
  state: {
    light: { fill: "#ecfdf5", stroke: "#059669", text: "#064e3b" },
    dark: { fill: "#0d352b", stroke: "#34d399", text: "#d1fae5" },
  },
  er: {
    light: { fill: "#fef3c7", stroke: "#b45309", text: "#78350f" },
    dark: { fill: "#3f2d12", stroke: "#f59e0b", text: "#fde68a" },
  },
  class: {
    light: { fill: "#f3e8ff", stroke: "#7c3aed", text: "#3b0764" },
    dark: { fill: "#32184d", stroke: "#c084fc", text: "#f3e8ff" },
  },
};

function diagramKind(source) {
  if (/^sequenceDiagram/.test(source)) return "sequence";
  if (/^stateDiagram-v2/.test(source)) return "state";
  if (/^erDiagram/.test(source)) return "er";
  if (/^classDiagram/.test(source)) return "class";
  if (/^mindmap/.test(source)) return "mindmap";
  if (/^timeline/.test(source)) return "timeline";
  return "flowchart";
}

const canvasBackground = {
  light: "#f8fafc",
  dark: "#131b22",
};

function diagramCss(kind, theme) {
  const mode = theme === "dark" ? "dark" : "light";
  const accent = typeAccents[kind]?.[mode];
  const base = `svg{background:${canvasBackground[mode]}}`;
  const common = `${base}.edgePath .path,.flowchart-link,.transition{stroke-width:1.8px}.edgeLabel rect{rx:4px}.label,.nodeLabel{font-weight:550}`;
  if (kind === "flowchart") return `${common}.cluster rect{rx:10px;stroke-width:1.5px;stroke-dasharray:5 4}.cluster .cluster-label span{font-weight:700}`;
  if (kind === "mindmap" || kind === "timeline") {
    // Mermaid's base theme can leave branch fills and connecting lines black.
    const colors = ["entry", "core", "ok", "store", "external", "async", "warn", "danger"];
    return base + colors.map((role, index) => {
      const [fill, stroke, text] = semanticRoles[role][mode];
      const group = `.section-${index - 1}`;
      return `${group} .node-bkg,${group} .label-container{fill:${fill}!important;stroke:${stroke}!important}
        ${group} text,${group} tspan{fill:${text}!important}
        ${group} line,.section-edge-${index - 1}{stroke:${stroke}!important}`;
    }).join("");
  }
  if (!accent) return common;
  if (kind === "sequence") return `${base}.actor{rx:8px;fill:${accent.fill};stroke:${accent.stroke};stroke-width:1.7px}text.actor{font-weight:700;fill:${accent.text}}.activation0,.activation1,.activation2{rx:3px;fill:${accent.activation};stroke:${accent.stroke};stroke-width:1.2px}.note{rx:7px;fill:${accent.note};stroke:${accent.noteStroke};stroke-width:1.4px}.noteText{font-weight:650}.loopLine{stroke-dasharray:6 4;stroke-width:1.5px}`;
  if (kind === "state") return `${base}.stateGroup rect,.node rect{rx:8px;fill:${accent.fill};stroke:${accent.stroke};stroke-width:1.6px}.stateLabel text,.nodeLabel{font-weight:650;fill:${accent.text}}.transition{stroke:${accent.stroke};stroke-width:1.8px}`;
  if (kind === "er") return `${base}.entityBox{rx:6px;fill:${accent.fill};stroke:${accent.stroke};stroke-width:1.6px}.entityLabel{font-weight:750;fill:${accent.text}}.attributeBoxOdd,.attributeBoxEven{fill-opacity:.28}.relationshipLabelBox{rx:4px}`;
  return `${base}.classGroup rect{fill:${accent.fill};stroke:${accent.stroke};stroke-width:1.6px}.classGroup .title{font-weight:750;fill:${accent.text}}.classGroup line{stroke:${accent.stroke};stroke-width:1.1px}
    .node .outer-path{filter:none!important}
    .node .outer-path path[stroke="none"]{fill:${accent.fill}!important}
    .node .outer-path path[fill="none"]{stroke:${accent.stroke}!important}
    .node text,.node tspan{fill:${accent.text}!important}`;
}

function decorateSvg(svg, source, theme) {
  const css = diagramCss(diagramKind(source), theme);
  return svg.replace(/<svg([^>]*)>/, `<svg$1><style>${css}</style>`);
}

globalThis.KnowledgeSeaMermaid = { semanticClassDefs, withSemanticClassDefs, diagramCss, decorateSvg, postRendererReady };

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

if (typeof window !== "undefined") {
  let renderToken = 0;
  window.addEventListener("message", (event) => {
    if (event.source !== window.parent || !Array.isArray(event.data?.sources)) return;
    const { sources, maxSize, theme, renderId } = event.data;
    const token = ++renderToken;
    void (async () => {
      const diagrams = [];
      if (window.mermaid) {
        mermaid.initialize({
          startOnLoad: false, securityLevel: "strict", htmlLabels: false, theme: "base",
          suppressErrorRendering: true, maxTextSize: maxSize, maxEdges: 40,
          themeVariables: theme === "dark" ? darkPalette : lightPalette,
          flowchart: { useMaxWidth: false, nodeSpacing: 50, rankSpacing: 56, wrappingWidth: 180, diagramPadding: 12 },
          sequence: { useMaxWidth: false, actorMargin: 42, messageMargin: 32, mirrorActors: false },
          state: { useMaxWidth: false, nodeSpacing: 44, rankSpacing: 56 },
          er: { useMaxWidth: false, nodeSpacing: 48, rankSpacing: 60 },
          class: { useMaxWidth: false, nodeSpacing: 44, rankSpacing: 60, hideEmptyMembersBox: true },
          mindmap: { useMaxWidth: false, padding: 14, maxNodeWidth: 180 },
          timeline: { useMaxWidth: false },
        });
        for (const [index, source] of sources.entries()) {
          if (token !== renderToken) return;
          try {
            const prepared = withSemanticClassDefs(source, theme);
            const { svg } = await mermaid.render(`article-diagram-${renderId ?? 0}-${index}`, prepared);
            const decorated = decorateSvg(svg, source, theme);
            diagrams.push(decorated);
            if (token === renderToken) {
              window.parent.postMessage({ type: "mermaid-diagram", renderId, index, svg: decorated }, "*");
            }
          } catch {
            diagrams.push(null);
          }
        }
      }
      if (token === renderToken) window.parent.postMessage({ renderId, diagrams }, "*");
    })();
  });
  postRendererReady(window);
}
