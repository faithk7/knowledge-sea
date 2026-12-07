import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ArticleWorkbench } from "../src/components/ArticleWorkbench";
import { SearchForm } from "../src/components/SearchForm";
import { StarButton } from "../src/components/StarButton";
import type { Query } from "../src/lib/search";

const query: Query = { q: "agent", topics: ["agents"], tags: [], starred: false, includeNotes: false, page: 1 };

afterEach(() => vi.unstubAllEnvs());

describe("accessibility markup", () => {
  it("connects the search input to its shortcut and filter hint", () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    const html = renderToStaticMarkup(<SearchForm query={query} topics={[{ id: "agents", label: "Agents" }]} tags={[]} />);
    expect(html).toContain('<label for="q">');
    expect(html).toContain('aria-keyshortcuts="/"');
    expect(html).toContain('aria-describedby="search-filter-hint"');
    expect(html).toContain('id="search-filter-hint"');
    expect(html).toContain('role="search"');
  });

  it("keeps the workbench toggle linked to the notes region and announces status politely", () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    const html = renderToStaticMarkup(<ArticleWorkbench slug="article" html="<p data-block-id=&quot;b&quot;>正文</p>" />);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-controls="note-drawer"');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
  });

  it("exposes star state without reading the decorative glyph", () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_SERVICE", "1");
    const html = renderToStaticMarkup(<StarButton slug="article" initial />);
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('aria-busy="false"');
    expect(html).toContain('aria-label="取消星标（当前已星标）"');
    expect(html).toContain('<span aria-hidden="true">★</span>');
  });
});
