import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { Window } from "happy-dom";
import { prepareMermaid, mermaidTitle } from "../src/lib/content/mermaid";


type RendererApi = {
  withSemanticClassDefs(source: string, theme: string): string;
  diagramCss(kind: string, theme: string): string;
  decorateSvg(svg: string, source: string, theme: string): string;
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
    expect(prepareMermaid("flowchart TD\nA[img: x]")).toBeNull();
    expect(prepareMermaid("flowchart TD\nA[url(x)]")).toBeNull();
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

  it("adds fixed diagram-type accents without changing the sandbox output contract", () => {
    const api = rendererApi();
    expect(api.diagramCss("sequence", "light")).toContain(".actor");
    expect(api.diagramCss("sequence", "dark")).not.toBe(api.diagramCss("sequence", "light"));
    expect(api.diagramCss("state", "light")).toContain(".stateGroup rect");
    expect(api.diagramCss("er", "light")).toContain(".entityBox");
    expect(api.diagramCss("class", "light")).toContain(".classGroup rect");
    const decorated = api.decorateSvg('<svg viewBox="0 0 1 1"></svg>', "classDiagram\nclass A", "dark");
    expect(decorated).toContain("<style>");
    expect(decorated).toContain(".classGroup rect");
  });
});
