// @vitest-environment happy-dom

import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArticleBackButton, HeaderArticleBackButton } from "../src/components/ArticleBackButton";
import { canGoBack, navigate } from "../src/desktop/router";

const router = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  refresh: vi.fn(),
  back: vi.fn(),
  canGoBack: undefined as (() => boolean) | undefined,
}));

const navState = vi.hoisted(() => ({
  pathname: "/articles/current/",
}));

vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => navState.pathname,
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function render(ui: ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(ui);
    await flush();
  });
  mounted.push({ root, container });
  return container;
}

async function click(element: Element) {
  await act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await flush();
  });
}

function mockHistoryLength(length: number) {
  Object.defineProperty(window.history, "length", { configurable: true, get: () => length });
}

function mockReferrer(referrer: string) {
  Object.defineProperty(document, "referrer", { configurable: true, get: () => referrer });
}

function mockNavigationEntries(entries: Array<string | null>, currentIndex: number) {
  Object.defineProperty(window, "navigation", {
    configurable: true,
    value: {
      currentEntry: { index: currentIndex },
      entries: () => entries.map((url) => ({ url })),
    },
  });
}

beforeEach(() => {
  window.history.replaceState(null, "", "/articles/current/");
  navState.pathname = "/articles/current/";
  router.push.mockReset();
  router.replace.mockReset();
  router.refresh.mockReset();
  router.back.mockReset();
  router.canGoBack = undefined;
});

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
  delete (window.history as unknown as { length?: number }).length;
  delete (document as unknown as { referrer?: string }).referrer;
  delete (window as unknown as { navigation?: unknown }).navigation;
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
});

describe("ArticleBackButton", () => {
  it("renders an accessible button with a visible 返回 label and decorative icon", async () => {
    const container = await render(<ArticleBackButton fallbackHref="/" />);
    const button = container.querySelector<HTMLButtonElement>("button.article-back-button");
    expect(button).not.toBeNull();
    expect(button?.type).toBe("button");
    expect(button?.textContent).toContain("返回");
    expect(button?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("calls window.history.back() when prior desktop in-app history exists", async () => {
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    router.canGoBack = canGoBack;
    window.history.replaceState(null, "", "/");
    navigate("/articles/current/");
    const container = await render(<ArticleBackButton fallbackHref="/" />);

    await click(container.querySelector("button.article-back-button")!);

    expect(back).toHaveBeenCalledTimes(1);
    expect(router.push).not.toHaveBeenCalled();
  });

  it("navigates to fallbackHref when there is no prior desktop in-app history", async () => {
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    router.canGoBack = canGoBack;
    const container = await render(<ArticleBackButton fallbackHref="/" />);

    await click(container.querySelector("button.article-back-button")!);

    expect(back).not.toHaveBeenCalled();
    expect(router.push).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledWith("/");
  });

  it("uses web history when the referrer is a same-origin app page", async () => {
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    mockHistoryLength(2);
    mockReferrer(`${window.location.origin}/search/?q=agent`);
    window.history.replaceState({ __NA: true }, "", "/articles/current/");
    const container = await render(<ArticleBackButton fallbackHref="/search/" />);

    await click(container.querySelector("button.article-back-button")!);

    expect(back).toHaveBeenCalledTimes(1);
    expect(router.push).not.toHaveBeenCalled();
  });

  it("uses the Navigation API when the immediately previous entry is in the app", async () => {
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    mockNavigationEntries([`${window.location.origin}/search/?q=agent`, null], 1);
    const container = await render(<ArticleBackButton fallbackHref="/search/" />);

    await click(container.querySelector("button.article-back-button")!);

    expect(back).toHaveBeenCalledTimes(1);
    expect(router.push).not.toHaveBeenCalled();
  });

  it("does not go back to an external entry even when an older app entry exists", async () => {
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    mockNavigationEntries([`${window.location.origin}/`, "https://external.example/", null], 2);
    const container = await render(<ArticleBackButton fallbackHref="/search/" />);

    await click(container.querySelector("button.article-back-button")!);

    expect(back).not.toHaveBeenCalled();
    expect(router.push).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledWith("/search/");
  });

  it("uses the web fallback for a direct article landing with only one history entry", async () => {
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    mockHistoryLength(1);
    window.history.replaceState({ __NA: true }, "", "/articles/current/");
    const container = await render(<ArticleBackButton fallbackHref="/search/" />);

    await click(container.querySelector("button.article-back-button")!);

    expect(back).not.toHaveBeenCalled();
    expect(router.push).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledWith("/search/");
  });
});

describe("HeaderArticleBackButton", () => {
  async function pressEscape(target: EventTarget = window, init: KeyboardEventInit = {}) {
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init });
    await act(async () => {
      target.dispatchEvent(event);
      await flush();
    });
    return event;
  }

  it("keeps back available across the app and disables it only at the home origin", async () => {
    router.canGoBack = () => false;
    navState.pathname = "/articles/demo/";
    const onArticle = await render(<HeaderArticleBackButton fallbackHref="/" />);
    const headerBtn = onArticle.querySelector<HTMLButtonElement>("button.article-back-button.in-header")!;
    expect(headerBtn.textContent).toContain("返回");
    expect(headerBtn.getAttribute("aria-keyshortcuts")).toBe("Escape");
    expect(headerBtn.getAttribute("title")).toBe("返回 (Esc)");
    expect(onArticle.querySelector(".header-brand-sep")).not.toBeNull();

    navState.pathname = "/";
    const onHome = await render(<HeaderArticleBackButton fallbackHref="/" />);
    expect(onHome.querySelector("button.article-back-button:disabled")).not.toBeNull();

    navState.pathname = "/queue/";
    const onQueue = await render(<HeaderArticleBackButton fallbackHref="/" />);
    await click(onQueue.querySelector("button.article-back-button")!);
    expect(router.replace).toHaveBeenCalledWith("/");

    router.canGoBack = () => true;
    navState.pathname = "/";
    const homeAgain = await render(<HeaderArticleBackButton fallbackHref="/" />);
    expect(homeAgain.querySelector<HTMLButtonElement>("button.article-back-button")?.disabled).toBe(false);
  });

  it("navigates back on Escape using history when available or fallbackHref otherwise", async () => {
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    router.canGoBack = () => true;
    navState.pathname = "/articles/demo/";
    await render(<HeaderArticleBackButton fallbackHref="/search/" />);

    const event1 = await pressEscape();
    expect(event1.defaultPrevented).toBe(true);
    expect(back).toHaveBeenCalledTimes(1);
    expect(router.replace).not.toHaveBeenCalled();

    back.mockClear();
    router.canGoBack = () => false;
    navState.pathname = "/articles/demo/";
    await pressEscape();
    expect(back).not.toHaveBeenCalled();
    expect(router.replace).toHaveBeenCalledTimes(1);
    expect(router.replace).toHaveBeenCalledWith("/search/");
  });

  it("is a no-op on Escape at clean / when disabled", async () => {
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    router.canGoBack = () => false;
    navState.pathname = "/";
    window.history.replaceState(null, "", "/");
    await render(<HeaderArticleBackButton fallbackHref="/" />);

    const event = await pressEscape();
    expect(event.defaultPrevented).toBe(false);
    expect(back).not.toHaveBeenCalled();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("blurs focused editable controls on first Escape and navigates back on second Escape", async () => {
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    router.canGoBack = () => false;
    navState.pathname = "/queue/";
    const container = await render(
      <>
        <HeaderArticleBackButton fallbackHref="/" />
        <input type="text" aria-label="文本" />
        <textarea aria-label="多行" />
      </>,
    );

    const input = container.querySelector<HTMLInputElement>("input")!;
    input.focus();
    const first = await pressEscape(input);
    expect(first.defaultPrevented).toBe(true);
    expect(document.activeElement).not.toBe(input);
    expect(router.replace).not.toHaveBeenCalled();

    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    textarea.focus();
    const blurOnDocument = await pressEscape(document);
    expect(blurOnDocument.defaultPrevented).toBe(true);
    expect(document.activeElement).not.toBe(textarea);
    expect(router.replace).not.toHaveBeenCalled();
    expect(back).not.toHaveBeenCalled();

    const second = await pressEscape(document.body);
    expect(second.defaultPrevented).toBe(true);
    expect(router.replace).toHaveBeenCalledTimes(1);
    expect(router.replace).toHaveBeenCalledWith("/");
  });

  it("navigates back immediately when focus is on non-editable controls like buttons or checkboxes", async () => {
    router.canGoBack = () => false;
    navState.pathname = "/queue/";
    const container = await render(
      <>
        <HeaderArticleBackButton fallbackHref="/" />
        <button type="button" id="plain-btn">按钮</button>
        <input type="checkbox" id="plain-check" />
      </>,
    );

    const button = container.querySelector<HTMLButtonElement>("#plain-btn")!;
    button.focus();
    await pressEscape(button);
    expect(router.replace).toHaveBeenCalledTimes(1);

    const checkbox = container.querySelector<HTMLInputElement>("#plain-check")!;
    checkbox.focus();
    await pressEscape(checkbox);
    expect(router.replace).toHaveBeenCalledTimes(2);
  });

  it("ignores IME composition, key repeat, modifier keys, and open dialogs", async () => {
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    router.canGoBack = () => false;
    navState.pathname = "/articles/demo/";
    await render(<HeaderArticleBackButton fallbackHref="/" />);

    await pressEscape(window, { isComposing: true });
    await pressEscape(window, { keyCode: 229 });
    await pressEscape(window, { repeat: true });
    await pressEscape(window, { metaKey: true });
    await pressEscape(window, { ctrlKey: true });
    await pressEscape(window, { altKey: true });
    await pressEscape(window, { shiftKey: true });

    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.appendChild(dialog);
    await pressEscape(window);
    dialog.remove();

    expect(back).not.toHaveBeenCalled();
    expect(router.replace).not.toHaveBeenCalled();
  });
});

describe("desktop router history tracking", () => {
  it("tracks push entries but not replace entries and follows popstate depth", async () => {
    window.history.replaceState(null, "", "/");
    expect(canGoBack()).toBe(false);

    navigate("/articles/base/", { replace: true });
    expect(window.location.pathname).toBe("/articles/base/");
    expect(canGoBack()).toBe(false);

    navigate("/articles/a/");
    expect(canGoBack()).toBe(true);
    navigate("/articles/b/");
    navigate("/articles/c/", { replace: true });
    expect(window.location.pathname).toBe("/articles/c/");
    expect(canGoBack()).toBe(true);

    window.history.back();
    await flush();
    expect(window.location.pathname).toBe("/articles/a/");
    expect(canGoBack()).toBe(true);

    window.history.back();
    await flush();
    expect(window.location.pathname).toBe("/articles/base/");
    expect(canGoBack()).toBe(false);
  });
});
