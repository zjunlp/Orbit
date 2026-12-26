import type { Page } from "playwright-core";

/** Install with Playwright addInitScript before navigation. No live daemon connection. */
export function installRunStream() {
  class FixtureSource extends EventTarget {
    readyState = 1;
    static CLOSED = 2;
    constructor() {
      super();
      window.addEventListener("fixture-stream", (event) => {
        if (this.readyState === FixtureSource.CLOSED) return;
        const { type, data } = (event as CustomEvent).detail;
        this.dispatchEvent(new MessageEvent(type, { data }));
      });
      setTimeout(() => this.dispatchEvent(new Event("open")), 0);
    }
    close() {
      this.readyState = FixtureSource.CLOSED;
    }
  }
  Object.defineProperty(window, "EventSource", { value: FixtureSource });
}

export const sendRunEvent = (page: Page, type: string, data: unknown = {}) =>
  page.evaluate(
    (value) => window.dispatchEvent(new CustomEvent("fixture-stream", { detail: value })),
    { type, data: JSON.stringify(data) },
  );
