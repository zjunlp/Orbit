import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { workerEntry } from "../src/cluster/tunnel.ts";
import { findWebDir } from "../src/daemon/server.ts";
import { packageLayout } from "../src/lib/package.ts";
import { readVersion, VERSION } from "../src/lib/version.ts";

let temp: string;
beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), "orbit layout-"));
});
afterEach(() => rmSync(temp, { recursive: true, force: true }));

function file(path: string, data: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

function manifest(path: string, version: string) {
  file(join(path, "package.json"), JSON.stringify({ name: "@zjunlp/orbit", version }));
}

function buildWeb(dir: string) {
  file(join(dir, "index.html"), "<title>Workbench</title>");
  mkdirSync(join(dir, "assets"));
}

it("uses the workspace Web build and the local worker in development", () => {
  expect(VERSION).not.toBe("0.0.0");
  const root = join(temp, "packages/orbit");
  const entry = join(root, "src/lib/package.ts");
  const web = join(temp, "packages/web/dist");
  const worker = join(root, "dist/worker.mjs");
  buildWeb(join(root, "src/daemon/web"));
  file(join(root, "src/cluster/worker.mjs"), "old");
  manifest(join(root, "src"), "1.0.0-stale");
  expect(packageLayout(entry).benchmarks).toBe(temp);
  expect(findWebDir(entry)).toBeNull();
  expect(() => workerEntry(entry)).toThrow("Rebuild or reinstall");
  expect(() => readVersion(entry)).toThrow("Reinstall Orbit");
  manifest(root, "2.0.0");
  file(worker, "current");
  buildWeb(web);
  expect(findWebDir(entry)).toBe(web);
  expect(workerEntry(entry)).toBe(worker);
  expect(readVersion(entry)).toBe("2.0.0");
});

it.each(["node_modules/@zjunlp/orbit", "site-packages/orbit_cli/_payload"])(
  "keeps %s independent of neighbouring packages",
  (layout) => {
    const root = join(temp, layout);
    const dist = join(root, "dist");
    const entry = join(dist, "chunk.mjs");
    const web = join(dist, "web");
    const worker = join(dist, "worker.mjs");
    buildWeb(join(dist, "../../../web/dist"));
    file(join(dist, "../../dist/worker.mjs"), "neighbour");
    manifest(dirname(root), "1.0.0-neighbour");
    expect(() => readVersion(entry)).toThrow("Reinstall Orbit");
    expect(findWebDir(entry)).toBeNull();
    expect(() => workerEntry(entry)).toThrow("Rebuild or reinstall");

    buildWeb(web);
    file(worker, "current");
    manifest(root, "2.0.0");
    expect(readVersion(entry)).toBe("2.0.0");
    expect(findWebDir(entry)).toBe(web);
    expect(workerEntry(entry)).toBe(worker);
    expect(packageLayout(entry).benchmarks).toBe(join(dist, "bench-assets"));

    file(join(web, "index.html"), "");
    file(worker, "");
    expect(findWebDir(entry)).toBeNull();
    expect(() => workerEntry(entry)).toThrow("Rebuild or reinstall");
  },
);

it.each(["", " ", "v2", "private fixture\n2.0.0", "2.3.4 ", "2.3.4\n"])(
  "rejects unreadable package versions without exposing their value (%j)",
  (version) => {
    const entry = join(temp, "dist", "cli.mjs");
    manifest(temp, version);
    expect(() => readVersion(entry)).toThrow(
      /^Cannot read the Orbit package version\. Reinstall Orbit or rebuild this checkout\.$/,
    );
    manifest(temp, "2.3.4-rc.2+local.3");
    expect(readVersion(entry)).toBe("2.3.4-rc.2+local.3");
  },
);

it.each(["web", "web/index.html", "web/assets", "worker.mjs"])(
  "rejects a redirected dist/%s",
  (part) => {
    const dist = join(temp, "dist");
    const entry = join(dist, "chunk.mjs");
    buildWeb(join(dist, "web"));
    file(join(dist, "worker.mjs"), "current");
    const moved = join(temp, "moved");
    renameSync(join(dist, part), moved);
    symlinkSync(moved, join(dist, part));
    if (part === "worker.mjs") expect(() => workerEntry(entry)).toThrow("Rebuild or reinstall");
    else expect(findWebDir(entry)).toBeNull();
  },
);
