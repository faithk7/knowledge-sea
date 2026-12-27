// @vitest-environment happy-dom

import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StickyArticleTitle } from "../src/components/StickyArticleTitle";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HEADER_HEIGHT = 64;
const HEADER_TOP = 12;
const TITLE_HEIGHT = 38;
let titleTop = 120;

type ObserverRecord = {
  callback: IntersectionObserverCallback;
  elements: Element[];
  rootMargin: string;
};

const observerRecords: ObserverRecord[] = [];

class MockIntersectionObserver {
  readonly root = null;
  readonly rootMargin: string;
  readonly thresholds: number[];
  readonly elements: Element[] = [];

  constructor(readonly callback: IntersectionObserverCallback, options: IntersectionObserverInit = {}) {
    this.rootMargin = options.rootMargin ?? "0px";
    this.thresholds = Array.isArray(options.threshold) ? options.threshold : [options.threshold ?? 0];
    observerRecords.push({ callback, elements: this.elements, rootMargin: this.rootMargin });
  }

  observe(target: Element) {
    this.elements.push(target);
  }

  unobserve(target: Element) {
    const index = this.elements.indexOf(target);
    if (index >= 0) this.elements.splice(index, 1);
  }

  disconnect() {
    this.elements.length = 0;
  }

  takeRecords() {
    return [];
  }
}

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function rect(top: number, height: number): DOMRect {
  return {
    x: 0,
    y: top,
    width: 800,
    height,
    top,
    right: 800,
    bottom: top + height,
    left: 0,
    toJSON: () => ({}),
  } as DOMRect;
}

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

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

function fixture(title: string) {
  return (
    <>
      <header className="site">Knowledge Sea<div id="article-context" /></header>
      <article>
        <StickyArticleTitle title={title} />
        <header>
          <h1>{title}</h1>
        </header>
        <div className="article-reading">正文</div>
      </article>
    </>
  );
}

async function triggerIntersection(isIntersecting: boolean) {
  const record = observerRecords[observerRecords.length - 1];
  expect(record).toBeDefined();
  const target = record!.elements[0];
  expect(target).toBeDefined();
  const entry = {
    boundingClientRect: rect(titleTop, TITLE_HEIGHT),
    intersectionRatio: isIntersecting ? 1 : 0,
    intersectionRect: isIntersecting ? rect(titleTop, TITLE_HEIGHT) : rect(0, 0),
    isIntersecting,
    rootBounds: rect(0, 768),
    target: target!,
    time: performance.now(),
  } as IntersectionObserverEntry;

  await act(async () => {
    record!.callback([entry], {} as IntersectionObserver);
    await flush();
  });
}

async function click(element: Element) {
  await act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await flush();
  });
}

beforeEach(() => {
  titleTop = 120;
  observerRecords.length = 0;
  Object.defineProperty(globalThis, "IntersectionObserver", { configurable: true, writable: true, value: MockIntersectionObserver });
  Object.defineProperty(window, "IntersectionObserver", { configurable: true, writable: true, value: MockIntersectionObserver });
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, writable: true, value: MockResizeObserver });
  Object.defineProperty(window, "ResizeObserver", { configurable: true, writable: true, value: MockResizeObserver });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.matches("header.site")) return rect(HEADER_TOP, HEADER_HEIGHT);
    if (this.matches("article > header h1")) return rect(titleTop, TITLE_HEIGHT);
    return rect(0, 0);
  });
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
  vi.restoreAllMocks();
});

describe("StickyArticleTitle", () => {
  it("stays hidden while article > header h1 is visible", async () => {
    const container = await render(fixture("滚动时保留标题"));
    await triggerIntersection(true);

    const region = container.querySelector(".sticky-article-title");
    const button = container.querySelector<HTMLButtonElement>(".sticky-article-title-button");
    expect(region?.getAttribute("aria-hidden")).toBe("true");
    expect(region?.classList.contains("visible")).toBe(false);
    expect(button?.tabIndex).toBe(-1);
  });

  it("becomes visible with the article title after the h1 scrolls above the viewport", async () => {
    const container = await render(fixture("滚动时保留标题"));
    titleTop = 8;
    await triggerIntersection(false);

    const region = container.querySelector(".sticky-article-title");
    const button = container.querySelector<HTMLButtonElement>(".sticky-article-title-button");
    expect(region?.getAttribute("aria-hidden")).toBe("false");
    expect(region?.classList.contains("visible")).toBe(true);
    expect(region?.textContent).toContain("滚动时保留标题");
    expect(button?.tabIndex).toBe(0);
    expect(button?.title).toBe("滚动时保留标题");
  });

  it("follows scroll fallback updates when the h1 position changes", async () => {
    const container = await render(fixture("滚动时保留标题"));
    titleTop = -20;

    await act(async () => {
      window.dispatchEvent(new Event("scroll"));
      await flush();
    });

    expect(container.querySelector(".sticky-article-title")?.getAttribute("aria-hidden")).toBe("false");
    expect(container.querySelector<HTMLButtonElement>(".sticky-article-title-button")?.tabIndex).toBe(0);
  });

  it("scrolls to the top when clicked", async () => {
    const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    const container = await render(fixture("滚动时保留标题"));
    titleTop = 8;
    await triggerIntersection(false);

    await click(container.querySelector(".sticky-article-title-button")!);

    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 0, behavior: "smooth" }));
  });

  it("uses the existing header for the title and progress line", async () => {
    const container = await render(fixture("滚动时保留标题"));
    const region = container.querySelector<HTMLElement>(".sticky-article-title");
    expect(region?.closest("header.site")).not.toBeNull();
    expect(container.querySelector("header.site .reading-progress")).not.toBeNull();
    expect(observerRecords.at(-1)?.rootMargin).toBe(`-${HEADER_TOP + HEADER_HEIGHT}px 0px 0px 0px`);
  });
});
