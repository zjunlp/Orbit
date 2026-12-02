import { afterEach, expect, it, vi } from "vitest";
import { browserNotify } from "../src/lib/browser-notify.ts";

vi.mock("../src/lib/router.ts", () => ({ navigate: vi.fn() }));
afterEach(() => vi.unstubAllGlobals());

it("does not claim a notification setting was saved when browser persistence fails", async () => {
  vi.stubGlobal("Notification", {
    permission: "granted",
    requestPermission: async () => "granted",
  });
  vi.stubGlobal("localStorage", {
    getItem: () => "1",
    setItem: () => {
      throw new DOMException("Full", "QuotaExceededError");
    },
    removeItem: () => {
      throw new DOMException("Blocked", "SecurityError");
    },
  });
  await expect(browserNotify.enable()).rejects.toThrow("Could not save the notification setting");
  expect(() => browserNotify.disable()).toThrow("Could not save the notification setting");
});

it("treats unreadable notification preferences as disabled", () => {
  vi.stubGlobal("Notification", { permission: "granted" });
  vi.stubGlobal("localStorage", {
    getItem: () => {
      throw new DOMException("Blocked", "SecurityError");
    },
  });
  expect(browserNotify.enabled()).toBe(false);
});
