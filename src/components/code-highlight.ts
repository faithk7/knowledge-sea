import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import go from "highlight.js/lib/languages/go";
import http from "highlight.js/lib/languages/http";
import ini from "highlight.js/lib/languages/ini";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import plaintext from "highlight.js/lib/languages/plaintext";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("css", css);
hljs.registerLanguage("json", json);
hljs.registerLanguage("yaml", yaml);
hljs.registerLanguage("bash", bash);
hljs.registerLanguage("python", python);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("go", go);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("markdown", markdown);
hljs.registerLanguage("diff", diff);
hljs.registerLanguage("http", http);
hljs.registerLanguage("ini", ini);
hljs.registerLanguage("plaintext", plaintext);

hljs.registerAliases(["ts", "tsx", "mts", "cts"], { languageName: "typescript" });
hljs.registerAliases(["js", "jsx", "mjs", "cjs"], { languageName: "javascript" });
hljs.registerAliases(["html", "svg", "xml"], { languageName: "xml" });
hljs.registerAliases(["yml"], { languageName: "yaml" });
hljs.registerAliases(["sh", "shell", "zsh"], { languageName: "bash" });
hljs.registerAliases(["py"], { languageName: "python" });
hljs.registerAliases(["rs"], { languageName: "rust" });
hljs.registerAliases(["golang"], { languageName: "go" });
hljs.registerAliases(["md"], { languageName: "markdown" });
hljs.registerAliases(["toml"], { languageName: "ini" });
hljs.registerAliases(["text", "txt"], { languageName: "plaintext" });

const LANGUAGE_CLASS = /\blanguage-([a-z0-9_+-]+)\b/i;
const BOX_DRAWING = /[┌┐└┘├└│─→←↑↓]/;
const PLAINTEXT = new Set(["plaintext", "text", "txt"]);
const AUTO_SUBSET = ["typescript", "javascript", "rust", "python", "go", "bash", "json", "yaml", "css", "xml", "sql"];

const LABELS: Record<string, string> = {
  typescript: "TS",
  ts: "TS",
  mts: "TS",
  cts: "TS",
  tsx: "TSX",
  javascript: "JS",
  js: "JS",
  mjs: "JS",
  cjs: "JS",
  jsx: "JSX",
  xml: "XML",
  html: "HTML",
  svg: "SVG",
  css: "CSS",
  json: "JSON",
  yaml: "YAML",
  yml: "YAML",
  bash: "Bash",
  sh: "Bash",
  shell: "Bash",
  zsh: "Bash",
  python: "Python",
  py: "Python",
  rust: "Rust",
  rs: "Rust",
  go: "Go",
  golang: "Go",
  sql: "SQL",
  markdown: "Markdown",
  md: "Markdown",
  diff: "Diff",
  http: "HTTP",
  ini: "INI",
  toml: "TOML",
};

function languageLabel(language: string): string | null {
  const normalized = language.toLowerCase();
  if (PLAINTEXT.has(normalized)) return null;
  return LABELS[normalized] ?? normalized.toUpperCase();
}

function applyHighlight(code: HTMLElement, pre: HTMLElement, raw: string, highlighted: string, language: string) {
  code.innerHTML = highlighted;
  if ((code.textContent ?? "") !== raw) {
    code.textContent = raw;
    return;
  }
  code.classList.add("hljs");
  code.dataset.highlighted = "true";
  const label = languageLabel(language);
  if (label) pre.dataset.lang = label;
}

export function highlightCodeBlocks(container: HTMLElement): void {
  for (const code of container.querySelectorAll<HTMLElement>("pre > code")) {
    if (code.classList.contains("language-mermaid") || code.closest(".mermaid-diagram, [data-mermaid-source]")) continue;
    if (code.dataset.highlighted === "true") continue;
    const pre = code.parentElement;
    if (!pre) continue;
    const raw = code.textContent ?? "";
    if (!raw.trim()) continue;

    const language = LANGUAGE_CLASS.exec(String(code.className))?.[1]?.toLowerCase() ?? null;
    if (language && PLAINTEXT.has(language)) continue;

    if (language && hljs.getLanguage(language)) {
      const result = hljs.highlight(raw, { language, ignoreIllegals: true });
      applyHighlight(code, pre, raw, result.value, language);
      continue;
    }

    if (BOX_DRAWING.test(raw)) continue;
    const result = hljs.highlightAuto(raw, AUTO_SUBSET);
    if (!result.language || result.relevance < 5) continue;
    applyHighlight(code, pre, raw, result.value, result.language);
  }
}
