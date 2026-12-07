import { describe, expect, it } from "vitest";
import { Window } from "happy-dom";
import { prepareMermaid, mermaidTitle } from "../src/lib/content/mermaid";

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
    expect(prepareMermaid("flowchart TD\nA[img: x]")).toBeNull();
    expect(prepareMermaid("flowchart TD\nA[url(x)]")).toBeNull();
  });
});
