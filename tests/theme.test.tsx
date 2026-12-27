// @vitest-environment happy-dom

import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { ThemeToggle } from "../src/components/ThemeToggle";
import {
  applyThemePreference,
  documentTheme,
  readThemePreference,
  resolveTheme,
  THEME_STORAGE_KEY,
} from "../src/lib/theme";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

let mounted: { root: Root; container: HTMLElement } | null = null;

afterEach(async () => {
  if (mounted) {
    await act(async () => {
      mounted!.root.unmount();
      await flush();
    });
    mounted.container.remove();
    mounted = null;
  }
  localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.style.colorScheme = "";
});

describe("theme resolution", () => {
  it("resolves system, light and dark preferences", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
    expect(resolveTheme("light", true)).toBe("light");
  });

  it("reads only explicit persisted preferences and applies system as no data-theme", () => {
    expect(readThemePreference({ getItem: () => null })).toBe("light");
    expect(readThemePreference({ getItem: () => "dark" })).toBe("dark");
    expect(readThemePreference({ getItem: () => "light" })).toBe("light");
    expect(readThemePreference({ getItem: () => "unexpected" })).toBe("system");

    applyThemePreference("dark", document.documentElement);
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(documentTheme(window)).toBe("dark");
    applyThemePreference("system", document.documentElement);
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
    expect(document.documentElement.style.colorScheme).toBe("light dark");
  });
});

describe("ThemeToggle", () => {
  it("renders an accessible labelled theme group", () => {
    const html = renderToStaticMarkup(<ThemeToggle />);
    expect(html).toContain('aria-label="主题模式"');
    expect(html).toContain('aria-label="浅色"');
    expect(html).toContain('aria-label="深色"');
    expect(html).toContain('aria-label="跟随系统"');
    expect(html).toContain('aria-pressed="true"');
  });

  it("persists and applies light, dark and system choices immediately", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted = { root, container };
    await act(async () => {
      root.render(<ThemeToggle />);
      await flush();
    });

    const click = async (label: string) => {
      const button = container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
      expect(button).not.toBeNull();
      await act(async () => {
        button!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await flush();
      });
    };

    await click("深色");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.style.colorScheme).toBe("dark");

    await click("浅色");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.style.colorScheme).toBe("light");

    await click("跟随系统");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("system");
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
    expect(document.documentElement.style.colorScheme).toBe("light dark");
  });
});

describe("global dark-mode css", () => {
  it("covers explicit dark mode and system dark mode unless light is explicit", () => {
    const css = readFileSync("src/app/globals.css", "utf8");
    expect(css).toContain(':root[data-theme="dark"]');
    expect(css).toContain(':root:not([data-theme="light"])');
    expect(css).toMatch(/@media \(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)/);
    expect(css).toContain(':root[data-theme="dark"] .selection-bubble');
    expect(css).toContain(':root:not([data-theme="light"]) .selection-bubble');
  });
});
