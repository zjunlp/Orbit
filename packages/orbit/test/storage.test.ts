import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, expect, it } from "vitest";
import { dataDirectories, ensureHome, orbitPaths, updateConfig } from "../src/config/paths.ts";

const root = mkdtempSync(join(tmpdir(), "orbit-storage-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const cli = (home: string, ...args: string[]) =>
  promisify(execFile)(
    process.execPath,
    [join(import.meta.dirname, "../src/bin.ts"), "config", ...args],
    { env: { PATH: process.env.PATH, ORBIT_HOME: home } },
  );

it("inspects an uninitialized home offline and configures its first directory", async () => {
  const home = join(root, "unused");
  const expected = join(home, "data");
  expect(JSON.parse((await cli(home, "--json")).stdout)).toMatchObject({
    home,
    data: expected,
    dataSource: "default",
    directories: dataDirectories(expected),
    maxConcurrentDockerRuns: null,
  });
  expect(existsSync(home)).toBe(false);
  const data = join(root, "large disk");
  await cli(home, "data", data);
  expect(readdirSync(home)).toEqual(["config.json"]);
  expect(readdirSync(data)).toEqual([]);
  expect((await cli(home, "data")).stdout.trim()).toBe(data);
  expect(statSync(join(home, "config.json")).mode & 0o777).toBe(0o600);
});

it("merges concurrent config changes without creating unrelated directories or exposing unknown fields", async () => {
  const home = join(root, "concurrent");
  const data = join(root, "bulk");
  mkdirSync(home);
  const file = join(home, "config.json");
  writeFileSync(file, JSON.stringify({ extra: "preserved" }));
  await Promise.all([cli(home, "max-docker-runs", "4"), cli(home, "data", data)]);
  expect(readdirSync(home)).toEqual(["config.json"]);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
    extra: "preserved",
    dataDir: data,
    maxConcurrentDockerRuns: 4,
  });
  const out = JSON.parse((await cli(home, "--json")).stdout);
  expect(out).toMatchObject({ data, dataSource: "config", maxConcurrentDockerRuns: 4 });
  expect(out).not.toHaveProperty("extra");
  await cli(home, "max-docker-runs", "unlimited");
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ extra: "preserved", dataDir: data });
});

it.each(["runs", "bench", "cache/bundles", "datasets", "bench-resources", "agent-versions"])(
  "keeps legacy %s in place across startup",
  (dir) => {
    const home = join(root, "legacy", dir);
    const old = join(home, dir);
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, "original"), "fixture");
    const paths = orbitPaths({ ORBIT_HOME: home });
    expect(paths).toMatchObject({ data: home, dataSource: "legacy" });
    ensureHome(paths);
    expect(existsSync(join(home, "data"))).toBe(false);
    expect(readFileSync(join(old, "original"), "utf8")).toBe("fixture");
  },
);

it("requires an explicit root if two layouts contain managed data", () => {
  const home = join(root, "mixed");
  const data = join(home, "data");
  for (const dir of [home, data]) mkdirSync(join(dir, "runs"), { recursive: true });
  const paths = orbitPaths({ ORBIT_HOME: home });
  expect(() => ensureHome(paths)).toThrow(/both.*ORBIT_DATA/);
  ensureHome(orbitPaths({ ORBIT_HOME: home, ORBIT_DATA: home }));
  updateConfig(paths, (config) => {
    config.dataDir = data;
  });
  expect(orbitPaths({ ORBIT_HOME: home })).toMatchObject({ data, dataSource: "config" });
});

it("preserves invalid or linked config files and reports startup errors without a stack trace", async () => {
  const home = join(root, "invalid");
  mkdirSync(home);
  const file = join(home, "config.json");
  writeFileSync(file, "[]");
  await expect(cli(home, "max-docker-runs", "2")).rejects.toMatchObject({
    stderr: expect.stringMatching(/^orbit: .*config.json: expected a JSON object\n$/),
  });
  expect(readFileSync(file, "utf8")).toBe("[]");
  const linkHome = join(root, "link");
  mkdirSync(linkHome);
  writeFileSync(file, "{}");
  symlinkSync(file, join(linkHome, "config.json"));
  const paths = orbitPaths({ ORBIT_HOME: linkHome });
  expect(() => updateConfig(paths, () => {})).toThrow(/linked configuration/);
  expect(readFileSync(file, "utf8")).toBe("{}");
  expect(readdirSync(linkHome)).toEqual(["config.json"]);
});

it("ignores unrelated regular files when detecting legacy directories", () => {
  const home = join(root, "regular");
  mkdirSync(home);
  for (const file of ["datasets", "cache"]) writeFileSync(join(home, file), "user file");
  expect(orbitPaths({ ORBIT_HOME: home })).toMatchObject({
    data: join(home, "data"),
    dataSource: "default",
  });
});

it("rejects a linked default data directory before creating any state underneath it", () => {
  const home = join(root, "default-link");
  const other = join(root, "other");
  mkdirSync(home);
  mkdirSync(other);
  symlinkSync(other, join(home, "data"));
  const paths = orbitPaths({ ORBIT_HOME: home });
  expect(() => ensureHome(paths)).toThrow(/private directory/);
  expect(readdirSync(other)).toEqual([]);
});
