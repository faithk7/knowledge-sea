// @vitest-environment happy-dom

import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ArticleWorkbench } from "../src/components/ArticleWorkbench";
import { highlightCodeBlocks } from "../src/components/code-highlight";
import type { Note } from "../src/lib/store/types";

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function highlightedTextPreserved(container: HTMLElement, before: string[]) {
  return [...container.querySelectorAll("pre > code")].every((code, index) => code.textContent === before[index]);
}

afterEach(async () => {
  while (mounted.length > 0) {
    const item = mounted.pop()!;
    await act(async () => {
      item.root.unmount();
      await flush();
    });
    item.container.remove();
  }
  document.body.innerHTML = "";
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("highlightCodeBlocks", () => {
  it("highlights fenced TypeScript, JavaScript, Rust, JSON, and Bash blocks with language badges", () => {
    const fixtures = [
      {
        id: "ts",
        className: "language-typescript",
        source: 'const answer: number = 42;\n// compute once\nconsole.log("answer", answer);',
        label: "TS",
      },
      {
        id: "js",
        className: "language-js",
        source: 'function read(input) {\n  return "ok";\n}',
        label: "JS",
      },
      {
        id: "rust",
        className: "language-rs",
        source: 'fn main() {\n  let msg = "hi";\n  println!("{}", msg);\n}',
        label: "Rust",
      },
      {
        id: "json",
        className: "language-json",
        source: '{"name":"ks","stars":42}',
        label: "JSON",
      },
      {
        id: "bash",
        className: "language-sh",
        source: '# comment\nexport PATH="$HOME/bin:$PATH"\necho "ready"',
        label: "Bash",
      },
    ];
    const container = document.createElement("div");
    container.innerHTML = fixtures.map(({ id, className, source }) => (
      `<pre id="${id}"><code class="${className}">${source.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</code></pre>`
    )).join("");
    const before = [...container.querySelectorAll("pre > code")].map((code) => code.textContent ?? "");

    highlightCodeBlocks(container);

    for (const { id, label } of fixtures) {
      const pre = container.querySelector<HTMLElement>(`#${id}`);
      const code = pre?.querySelector("code");
      expect(code?.classList.contains("hljs")).toBe(true);
      expect(code?.dataset.highlighted).toBe("true");
      expect(pre?.dataset.lang).toBe(label);
    }
    expect(container.querySelector(".hljs-keyword")).not.toBeNull();
    expect(container.querySelector(".hljs-string")).not.toBeNull();
    expect(container.querySelector(".hljs-comment")).not.toBeNull();
    expect(highlightedTextPreserved(container, before)).toBe(true);
  });

  it("auto-highlights untagged code but leaves plaintext trees and Mermaid blocks untouched", () => {
    const container = document.createElement("div");
    container.innerHTML = [
      '<pre id="auto"><code>this.messageListener = (event) => {\n  if (!event.data) return;\n  console.log("hello", event.data);\n};</code></pre>',
      '<pre id="plain"><code class="language-text">src\n├── index.ts\n└── app.tsx</code></pre>',
      '<pre id="tree"><code>src\n├── index.ts\n└── app.tsx</code></pre>',
      '<pre id="mermaid"><code class="language-mermaid">flowchart TB\n  A-->B</code></pre>',
    ].join("");

    highlightCodeBlocks(container);

    const auto = container.querySelector<HTMLElement>("#auto");
    expect(auto?.querySelector("code")?.classList.contains("hljs")).toBe(true);
    expect(auto?.querySelector(".hljs-keyword")).not.toBeNull();
    expect(auto?.dataset.lang).toBe("TS");

    for (const id of ["plain", "tree", "mermaid"]) {
      const pre = container.querySelector<HTMLElement>(`#${id}`);
      const code = pre?.querySelector("code");
      expect(code?.classList.contains("hljs")).toBe(false);
      expect(code?.dataset.highlighted).toBeUndefined();
      expect(pre?.dataset.lang).toBeUndefined();
    }
  });

  it("preserves code textContent exactly, including operators, entities, and newlines", () => {
    const container = document.createElement("div");
    const sources = [
      'const valid = a < b && c > d;\nconst text = "fish & chips";',
      '{"nested":{"ok":true},"items":[1,2,3]}',
      'fn main() {\n  println!("a < b");\n}',
    ];
    for (const [index, source] of sources.entries()) {
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      code.className = ["language-typescript", "language-json", "language-rust"][index]!;
      code.textContent = source;
      pre.appendChild(code);
      container.appendChild(pre);
    }

    highlightCodeBlocks(container);

    expect([...container.querySelectorAll("pre > code")].map((code) => code.textContent)).toEqual(sources);
  });
});

describe("code highlighting with inline notes", () => {
  it("wraps note quotes inside hljs token spans and unwraps them without changing the code text", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    const rawCode = "const messageListener = (event) => {\n  if (!event.data) return;\n};";
    const quote = "const messageListener = (event)";
    const note: Note = {
      id: "code-note",
      slug: "article",
      kind: "note",
      status: "open",
      blockId: "code-block",
      quoteExact: quote,
      quotePrefix: null,
      quoteSuffix: " => {",
      quoteRaw: null,
      snippetKind: null,
      snippetLanguage: null,
      blockIndex: null,
      anchorSection: null,
      anchorArticleUpdatedAt: null,
      body: `划线：${quote}`,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({ notes: [note], replies: [] }),
    })));
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const html = `<pre data-block-id="code-block"><code class="language-typescript">${rawCode}</code></pre>`;

    await act(async () => {
      root.render(<ArticleWorkbench slug="article" html={html} />);
      await flush();
      await flush();
    });
    mounted.push({ root, container });

    const code = container.querySelector<HTMLElement>("pre code");
    expect(code?.classList.contains("hljs")).toBe(true);
    expect(code?.textContent).toBe(rawCode);
    const marks = [...container.querySelectorAll<HTMLElement>("mark.note-highlight")];
    expect(marks.length).toBeGreaterThan(1);
    expect(marks.map((mark) => mark.textContent).join("")).toBe(quote);
    expect(marks.some((mark) => mark.parentElement?.className.includes("hljs-"))).toBe(true);

    await act(async () => {
      root.unmount();
      await flush();
    });
    mounted.pop();
    expect(container.querySelector("mark.note-highlight")).toBeNull();
    expect(code?.textContent).toBe(rawCode);
    expect(code?.querySelector(".hljs-keyword")?.textContent).toBe("const");
    container.remove();
  });
});

describe("site footer", () => {
  it("centers the site footer text", () => {
    const css = readFileSync("src/app/globals.css", "utf8");
    const footerRule = /footer\.site\s*\{([^}]+)\}/.exec(css)?.[1] ?? "";
    expect(footerRule).toContain("text-align: center");
  });
});
