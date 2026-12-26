// Exercise the daemon's real routing with synthetic build files and no running services.
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { type AppDeps, createApp } from "../src/daemon/app.ts";

const webDir = mkdtempSync(join(tmpdir(), "orbit-web-entry-"));
const html = '<script type="module" src="/assets/app-abc.js"></script>';
const script = "export const version = 1;";
mkdirSync(join(webDir, "assets"));
writeFileSync(join(webDir, "index.html"), html);
writeFileSync(join(webDir, "assets/app-abc.js"), script);
const chunk = "/assets/RunDetail-a_123-Z9.js";
writeFileSync(join(webDir, chunk), script);
afterAll(() => rmSync(webDir, { recursive: true, force: true }));

const token = "fixture-daemon-token";
const headers = { authorization: `Bearer ${token}` };
const app = createApp({ token, webDir, runs: new EventEmitter() } as AppDeps);
const deepLink = "/bench/fixture/trials/one?report=1";

it("keeps login private and revalidates the HTML entry on every route", async () => {
  const login = await app.request(`/login?token=${token}&next=${encodeURIComponent(deepLink)}`);
  expect(login.status).toBe(302);
  expect(login.headers.get("location")).toBe(deepLink);
  expect(login.headers.get("cache-control")).toBe("no-store");
  for (const path of ["/", "/index.html", deepLink]) {
    const page = await app.request(path);
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-cache");
    expect(await page.text()).toBe(html);
    const head = await app.request(path, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("cache-control")).toBe("no-cache");
    expect(head.headers.get("content-length")).toBe(String(Buffer.byteLength(html)));
    expect(await head.text()).toBe("");
  }
});

it("serves built files and returns 404 for missing chunks instead of the HTML entry", async () => {
  const asset = await app.request("/assets/app-abc.js");
  expect(asset.headers.get("content-type")).toMatch(/javascript/);
  expect(asset.headers.has("last-modified")).toBe(true);
  expect(asset.headers.has("cache-control")).toBe(false);
  expect(await asset.text()).toBe(script);
  for (const path of ["/assets/old.js", "/assets/old.css", "/assets/old-12345678.js"]) {
    const missing = await app.request(path);
    expect(missing.status).toBe(404);
    expect(missing.headers.has("cache-control")).toBe(false);
    expect(missing.headers.get("content-type")).not.toMatch(/html/);
    expect((await app.request(path, { method: "HEAD" })).status).toBe(404);
  }
});

it("caches successful reads of content-hashed assets in the browser", async () => {
  const policy = "private, max-age=31536000, immutable";
  const full = await app.request(chunk);
  expect(full.headers.get("cache-control")).toBe(policy);
  expect(await full.text()).toBe(script);
  const head = await app.request(chunk, { method: "HEAD" });
  expect(head.headers.get("cache-control")).toBe(policy);
  expect(await head.text()).toBe("");
  const part = await app.request(chunk, { headers: { range: "bytes=0-5" } });
  expect(part.status).toBe(206);
  expect(part.headers.get("cache-control")).toBe(policy);
  expect(await part.text()).toBe("export");
  const invalid = await app.request(chunk, { headers: { range: "bytes=999-" } });
  expect(invalid.status).toBe(416);
  expect(invalid.headers.has("cache-control")).toBe(false);
});

it("explains how to recover an absent UI at the root and deep links", async () => {
  const daemon = createApp({ token, webDir: null, runs: new EventEmitter() } as AppDeps);
  for (const path of ["/", deepLink]) {
    const failure = await daemon.request(path);
    expect(failure.status).toBe(503);
    expect(failure.headers.get("cache-control")).toBe("no-store");
    expect(await failure.text()).toContain("Reinstall Orbit");
  }
  expect((await daemon.request(chunk)).status).toBe(404);
});

it("keeps unmatched API requests behind authentication and returns JSON with or without the UI", async () => {
  const daemon = createApp({ token, webDir: null, runs: new EventEmitter() } as AppDeps);
  expect(await (await daemon.request("/")).text()).toContain("Web UI is not built");
  for (const handler of [app, daemon]) {
    const path = "/api/v1/unknown";
    expect((await handler.request(path)).status).toBe(401);
    const missing = await handler.request(path, { headers });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "not found" });
    expect((await handler.request("/api/v1/health", { headers })).status).toBe(200);
  }
});
