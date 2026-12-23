import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { Window } from "happy-dom";
import { prepareMermaid, validateMermaid, mermaidTitle } from "../src/lib/content/mermaid";
import { detectDiagramTheme } from "../src/components/article-diagrams";


type RendererApi = {
  withSemanticClassDefs(source: string, theme: string): string;
  diagramCss(kind: string, theme: string): string;
  decorateSvg(svg: string, source: string, theme: string): string;
  postRendererReady(win: { setTimeout: typeof setTimeout; parent: { postMessage(message: unknown, targetOrigin: string): void } }): void;
};

function rendererApi(): RendererApi {
  const context = { console } as { console: Console; KnowledgeSeaMermaid?: RendererApi };
  vm.createContext(context);
  vm.runInContext(readFileSync("public/mermaid-renderer.js", "utf8"), context);
  return context.KnowledgeSeaMermaid!;
}

const startupDiagram = `sequenceDiagram
  accTitle: 启动与就绪
  participant H as DSH Host
  participant R as Runtime
  participant S as Setup
  participant X as Sessions
  H->>R: new Runtime(ctx, machine, restart)
  R->>S: run(settings)
  alt setup 未完成
    S-->>R: false
  else setup 完成
    S-->>R: true
    R->>X: install(); ensure(masterId)
    R-->>H: health = ready
  end
`;

const mermaidApi = async () => {
  const dom = new Window();
  for (const key of ["window", "document", "navigator", "DOMParser", "XMLSerializer", "HTMLElement", "SVGElement", "Element", "Node", "CustomEvent"] as const) {
    Object.defineProperty(globalThis, key, { value: key === "window" ? dom : dom[key], configurable: true, writable: true });
  }
  return (await import("mermaid")).default;
};

it("parses each diagram type used in paragraph repairs", async () => {
  const { renderDiagram } = await import("../src/lib/worker/paragraph-diagrams");
  const mermaid = await mermaidApi();
  for (const kind of ["activity", "state", "sequence", "class"]) {
    const chart = renderDiagram({ kind, line: 3, title: "请求如何入队", nodes: ["接收器", "任务队列"], edges: [[0, 1, "提交请求"]] });
    expect(chart?.source).toContain("accTitle: 请求如何入队");
    await expect(mermaid.parse(chart!.source)).resolves.toBeTruthy();
  }
});

describe("prepareMermaid", () => {
  it("escapes semicolons inside sequence message text", () => {
    const prepared = prepareMermaid(startupDiagram);
    expect(prepared).toContain("R->>X: install()#59; ensure(masterId)");
    expect(prepared).not.toContain("install(); ensure");
    expect(mermaidTitle(startupDiagram)).toBe("启动与就绪");
  });

  it("lets Mermaid 12.4.1 parse the prepared startup sequence diagram", async () => {
    const mermaid = await mermaidApi();
    await expect(mermaid.parse(prepareMermaid(startupDiagram)!)).resolves.toMatchObject({ diagramType: "sequence" });
    await expect(mermaid.parse(startupDiagram)).rejects.toThrow();
  });

  it("does not alter semicolon syntax outside sequence message text", () => {
    const flowchart = "flowchart TD\n  A[one;two] --> B";
    expect(prepareMermaid(flowchart)).toBe(flowchart);
  });

  it("preserves sequence statement separators while escaping message semicolons", () => {
    expect(prepareMermaid("sequenceDiagram\nA->>B: one; B->>C: two")).toBe("sequenceDiagram\nA->>B: one; B->>C: two");
    expect(prepareMermaid("sequenceDiagram\nA->>B: one;")).toBe("sequenceDiagram\nA->>B: one;");
    expect(prepareMermaid("sequenceDiagram\nNote over A,B: x; y")).toBe("sequenceDiagram\nNote over A,B: x#59; y");
  });

  it("keeps rejecting directives, HTML, interactions, images and URL functions", () => {
    expect(prepareMermaid("sequenceDiagram\n%%{init:{}}%%\nA->>B: hi")).toBeNull();
    expect(prepareMermaid("sequenceDiagram\nA->>B: <script>alert(1)</script>")).toBeNull();
    expect(prepareMermaid("sequenceDiagram\nA->>B: hi\nclick A call x()")).toBeNull();
    expect(prepareMermaid("flowchart TD\nstyle A fill:red")).toBeNull();
    expect(prepareMermaid("flowchart TD\nclassDef x fill:red")).toBeNull();
    expect(prepareMermaid("flowchart TD\nlinkStyle 0 stroke:red")).toBeNull();
    expect(prepareMermaid('flowchart TD\nA@{ img: "https://example.com/p.png" }')).toBeNull();
    expect(prepareMermaid('flowchart TD\nA@{ icon: "fa:user" }')).toBeNull();
    expect(prepareMermaid("flowchart TD\nA[url(x)]")).toBeNull();
    expect(prepareMermaid("mindmap\n  root\n  ::icon(fa fa-book)")).toBeNull();
    expect(validateMermaid("sequenceDiagram\n%%{init:{}}%%\nA->>B: hi")).toMatchObject({ ok: false, code: "directive" });
    expect(validateMermaid('flowchart TD\nA@{ img: "https://example.com/p.png" }')).toMatchObject({ ok: false, code: "embedded_attr" });
    expect(validateMermaid("flowchart TD\nA[url(x)]")).toMatchObject({ ok: false, code: "embedded_url" });
    expect(validateMermaid("sequenceDiagram\nA->>B: <script>alert(1)</script>")).toMatchObject({ ok: false, code: "unsafe_html" });
    expect(validateMermaid("flowchart TD\nstyle A fill:red")).toMatchObject({ ok: false, code: "command" });
    expect(validateMermaid("gantt\n  title x")).toMatchObject({ ok: false, code: "unsupported_header" });
  });

  it("allows benign sequence participant aliases like Img:/Icon:, cross-line comparisons, mindmap labels, and widened generics", async () => {
    const mermaid = await mermaidApi();
    const bloub = `sequenceDiagram
  accTitle: 纹理加载失败时旧头像如何保留并重试
  participant App as 应用
  participant Plush as Plush 播放器
  participant Res as 纹理资源
  participant Img as 图片加载
  participant Core as 核心播放器

  App->>Plush: 切换 character
  Plush->>Res: get 新纹理
  Res->>Img: 解码 WebP
  alt 加载成功
    Img-->>Res: 图片元素
    Res-->>Plush: 刷新就绪状态
    Plush->>Core: hold 过渡时长
    Plush-->>App: onTextureStatus ready
  else 加载失败
    Img-->>Res: 解码失败
    Res-->>Plush: 错误并刷新
    Note over Plush,Core: 未就绪时不覆盖当前外观
    Plush-->>App: onTextureStatus error
    App->>Plush: 换目标再切回
    Plush->>Res: 重新 get
  end`;
    const bloubPrepared = prepareMermaid(bloub);
    expect(bloubPrepared).toBeTruthy();
    await expect(mermaid.parse(bloubPrepared!)).resolves.toMatchObject({ diagramType: "sequence" });

    const iconAlias = "sequenceDiagram\n  accTitle: 图标\n  participant A as 应用\n  participant Icon as 图标库\n  A->>Icon: 加载 icon: home";
    expect(prepareMermaid(iconAlias)).toBeTruthy();
    await expect(mermaid.parse(prepareMermaid(iconAlias)!)).resolves.toMatchObject({ diagramType: "sequence" });

    expect(prepareMermaid("flowchart TD\n  A[img: x] --> B")).toBe("flowchart TD\n  A[img: x] --> B");

    const crossLine = "flowchart TD\n  A[\"x<y\"]\n  B[\"y>z\"]\n  A --> B";
    expect(prepareMermaid(crossLine)).toBe(crossLine);
    await expect(mermaid.parse(crossLine)).resolves.toMatchObject({ diagramType: "flowchart-v2" });

    const mapLabels = "mindmap\n  root((UI))\n    style guide\n    click handler\n    link checker";
    expect(prepareMermaid(mapLabels)).toBe(mapLabels);
    await expect(mermaid.parse(mapLabels)).resolves.toMatchObject({ diagramType: "mindmap" });

    const timelineLabels = "timeline\n  2026 : style guide\n  2027 : click handler";
    expect(prepareMermaid(timelineLabels)).toBe(timelineLabels);
    await expect(mermaid.parse(timelineLabels)).resolves.toMatchObject({ diagramType: "timeline" });

    const generics = "sequenceDiagram\n  accTitle: 泛型\n  A->>B: Map<K, V> Array<string> Promise<void> Observable<BaseEvent>";
    const genericsPrepared = prepareMermaid(generics)!;
    expect(genericsPrepared).toContain("Map#60;K, V#62;");
    expect(genericsPrepared).toContain("Array#60;string#62;");
    expect(genericsPrepared).toContain("Promise#60;void#62;");
    expect(genericsPrepared).toContain("Observable#60;BaseEvent#62;");
    await expect(mermaid.parse(genericsPrepared)).resolves.toMatchObject({ diagramType: "sequence" });
  });

  it("parses rendered paragraph diagrams with safe code punctuation across all 4 kinds", async () => {
    const { renderDiagramDetailed } = await import("../src/lib/worker/paragraph-diagrams");
    const mermaid = await mermaidApi();
    for (const kind of ["sequence", "class", "state", "activity"] as const) {
      const rendered = renderDiagramDetailed({
        line: 3,
        kind,
        title: "调用链 A + B → C",
        nodes: ["drawScene() / 层", "output/mcp: B(1+2)"],
        edges: [[0, 1, "触发(a, b)：同步"]],
      });
      expect(rendered.ok, JSON.stringify(rendered)).toBe(true);
      if (rendered.ok) {
        await expect(mermaid.parse(rendered.source)).resolves.toBeTruthy();
      }
    }
  });

  it("parses the authoring examples and keeps mind map titles outside the node tree", async () => {
    const mermaid = await mermaidApi();
    const guide = readFileSync("config/dsh-skills/mermaid-diagram-specialist.md", "utf8");
    const examples = [...guide.matchAll(/```mermaid\n([\s\S]*?)```/g)].map(match => match[1]!);
    expect(new Set(examples.map(source => source.split(/\s/)[0])).size).toBe(7);
    for (const source of examples) {
      expect(mermaidTitle(source)).toBeTruthy();
      const prepared = prepareMermaid(source);
      expect(prepared).toBeTruthy();
      if (source.startsWith("mindmap")) expect(prepared).not.toContain("accTitle:");
      await expect(mermaid.parse(prepared!)).resolves.toBeTruthy();
    }
    for (const kind of ["mindmap", "timeline"]) {
      const api = rendererApi();
      expect(api.diagramCss(kind, "dark")).toContain(".node-bkg");
      expect(api.diagramCss(kind, "dark")).not.toEqual(api.diagramCss(kind, "light"));
    }
  });

  it("accepts classDiagram and semantic flowchart role shorthand", () => {
    const flowchart = "flowchart TD\n  accTitle: 语义角色\n  A([入口]):::entry --> B[(队列)]:::store\n  B --> C{重试?}:::warn\n  C -->|否| D[失败]:::danger";
    expect(prepareMermaid(flowchart)).toBe(flowchart);
    const classDiagram = "classDiagram\n  accTitle: 适配层\n  class HarnessAdapter {\n    <<interface>>\n    +run(request) Promise~HarnessResult~\n  }\n  HarnessAdapter <|.. DeepSeekHarnessAdapter";
    expect(prepareMermaid(classDiagram)).toBe(classDiagram);
  });

  it("injects distinct light and dark semantic class definitions only for flowcharts", async () => {
    const api = rendererApi();
    const source = "flowchart TD\nA([入口]):::entry --> B[(SQLite)]:::store\nB --> C[失败]:::danger\nD[LLM]:::external -.-> C";
    const light = api.withSemanticClassDefs(source, "light");
    const dark = api.withSemanticClassDefs(source, "dark");
    for (const role of ["entry", "store", "danger", "external"]) {
      expect(light).toContain(`classDef ${role}`);
      expect(dark).toContain(`classDef ${role}`);
    }
    expect(light).toContain("fill:#e0f2fe");
    expect(dark).toContain("fill:#0c3548");
    expect(light).toContain("stroke-dasharray:5 4");
    expect(light).not.toBe(dark);
    expect(api.withSemanticClassDefs("sequenceDiagram\nA->>B: x", "light")).toBe("sequenceDiagram\nA->>B: x");

    const mermaid = await mermaidApi();
    await expect(mermaid.parse(light)).resolves.toMatchObject({ diagramType: "flowchart-v2" });
    await expect(mermaid.parse(dark)).resolves.toMatchObject({ diagramType: "flowchart-v2" });
  });

  it("defers the renderer-ready signal so sandboxed SVG layout is measurable", () => {
    vi.useFakeTimers();
    try {
      const api = rendererApi();
      const messages: unknown[] = [];
      const win = {
        setTimeout,
        parent: { postMessage: (message: unknown, targetOrigin: string) => messages.push([message, targetOrigin]) },
      };
      api.postRendererReady(win);
      expect(messages).toEqual([]);
      vi.runAllTimers();
      expect(messages).toEqual([[{ type: "mermaid-renderer-ready" }, "*"]]);
      expect(readFileSync("public/mermaid-renderer.js", "utf8")).not.toContain("SVGGraphicsElement.prototype.getBBox");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the renderer frame measurable in-viewport (avoiding cross-origin throttling) and lets wide diagrams scroll", () => {
    const css = readFileSync("src/app/globals.css", "utf8");
    const frameRule = /\.diagram-renderer\s*\{([^}]+)\}/.exec(css)?.[1] ?? "";
    expect(frameRule).toContain("width: 960px");
    expect(frameRule).toContain("height: 600px");
    expect(frameRule).not.toContain("height: 0");
    expect(frameRule).toContain("left: 0");
    expect(frameRule).toContain("opacity: 0");
    expect(frameRule).toContain("z-index: -1");
    expect(frameRule).not.toContain("left: -10000px");
    expect(frameRule).not.toContain("visibility: hidden");
    const imageRule = /\.prose \.article-diagram\s*\{([^}]+)\}/.exec(css)?.[1] ?? "";
    expect(imageRule).toContain("max-width: none");
  });

  it("lets Mermaid 12.4.1 parse the multiline CJK repository-map flowchart", async () => {
    const source = `flowchart LR
  accTitle: 仓库目录到运行组件
  PATCH["cordis.patch.yml<br/>插件与 preset"] --> IDX["src/index.ts<br/>插件入口"]
  IDX --> RT["src/app/runtime.ts<br/>组合根"]
  RT --> CORE["src/core<br/>Engine 与领域规则"]
  RT --> APP["src/app<br/>Store / Effects / Passes / Outbox / Sessions"]
  RT --> SRC["src/sources<br/>SourceKind / Registry / GitHub / Feishu"]
  RT --> EXE["src/executor/dsh.ts<br/>Worker 执行"]
  APP --> DB[("SQLite")]
  CLI["src/client<br/>管理面板"] --> HTTP["src/app/http.ts<br/>本地 API"]
  HTTP --> RT
  PROMPT["prompts / skills<br/>模型指令"] --> APP
  INFRA["src/infra<br/>CLI / 环境 / health"] --> SRC
  INFRA --> EXE
`;
    const prepared = prepareMermaid(source);
    expect(prepared).toBe(source.trimEnd());
    const mermaid = await mermaidApi();
    await expect(mermaid.parse(prepared!)).resolves.toMatchObject({ diagramType: "flowchart-v2" });
  });

  it("adds fixed diagram-type accents and opaque canvas background without changing the sandbox output contract", () => {
    const api = rendererApi();
    expect(api.diagramCss("flowchart", "light")).toContain("svg{background:#f8fafc}");
    expect(api.diagramCss("flowchart", "dark")).toContain("svg{background:#131b22}");
    expect(api.diagramCss("sequence", "light")).toContain("svg{background:#f8fafc}");
    expect(api.diagramCss("sequence", "dark")).toContain("svg{background:#131b22}");
    expect(api.diagramCss("sequence", "light")).toContain(".actor");
    expect(api.diagramCss("sequence", "dark")).not.toBe(api.diagramCss("sequence", "light"));
    expect(api.diagramCss("state", "light")).toContain(".stateGroup rect");
    expect(api.diagramCss("er", "light")).toContain(".entityBox");
    expect(api.diagramCss("class", "light")).toContain(".classGroup rect");
    const decorated = api.decorateSvg('<svg viewBox="0 0 1 1"></svg>', "classDiagram\nclass A", "dark");
    expect(decorated).toContain("<style>");
    expect(decorated).toContain("svg{background:#131b22}");
    expect(decorated).toContain(".classGroup rect");
  });

  it("enables bottom participant boxes (mirrorActors: true) so sequence lifelines terminate cleanly", () => {
    const renderer = readFileSync("public/mermaid-renderer.js", "utf8");
    expect(renderer).toMatch(/sequence:\s*\{[^}]*\bmirrorActors:\s*true\b/);
  });

  it("detects externally darkened diagram surfaces even when documentTheme resolves to light", () => {
    const win = new Window();
    try {
      const pre = win.document.createElement("pre");
      win.document.body.append(pre);
      pre.style.backgroundColor = "rgb(28, 30, 32)";
      expect(detectDiagramTheme(win as unknown as globalThis.Window, pre as unknown as Element)).toBe("dark");

      pre.style.backgroundColor = "rgb(248, 250, 252)";
      expect(detectDiagramTheme(win as unknown as globalThis.Window, pre as unknown as Element)).toBe("light");

      pre.style.backgroundColor = "rgba(0, 0, 0, 0)";
      win.document.body.style.backgroundColor = "rgb(38, 36, 31)";
      expect(detectDiagramTheme(win as unknown as globalThis.Window, pre as unknown as Element)).toBe("dark");
    } finally {
      win.close();
    }
  });
});
