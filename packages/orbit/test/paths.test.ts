import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { daemonPaths, orbitPaths, readConfig, runDirs, writeConfig } from "../src/config/paths.ts";
import { Folder, inFolder } from "../src/contracts/index.ts";
import { processEnv, spawnProcess } from "../src/executor/process/group.ts";

const home = mkdtempSync(join(tmpdir(), "orbit-paths-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

it.each(["-1", "+80", "port", "1.2", "65536", "2e3", " "])(
  "rejects invalid ORBIT_PORT %s before initializing state",
  (value) => {
    expect(() => orbitPaths({ ORBIT_HOME: home, ORBIT_PORT: value })).toThrow(/ORBIT_PORT/);
  },
);

it("allows an ephemeral port for isolated daemons", () => {
  expect(orbitPaths({ ORBIT_HOME: home, ORBIT_PORT: "0" })).toMatchObject({
    port: 0,
    portSet: true,
  });
});

describe("data directory", () => {
  it("requires an explicit state path for an unexpanded home variable", () => {
    expect(() => orbitPaths({ ORBIT_HOME: "~/.orbit", HOME: home })).toThrow(/ORBIT_HOME.*\$HOME/);
    expect(daemonPaths({ ORBIT_HOME: "./~/.orbit", HOME: home }).home).toBe(
      join(process.cwd(), "~", ".orbit"),
    );
  });

  it("anchors a relative home before a process changes working directory", async () => {
    const root = join(home, "relative home");
    const paths = orbitPaths({ ORBIT_HOME: relative(process.cwd(), root) });
    expect(paths.home).toBe(root);
    const dirs = runDirs(paths, "fixture");
    mkdirSync(dirs.output, { recursive: true });
    const exitFile = join(dirs.root, "exit-code");
    const env = processEnv({
      binDir: join(dirs.root, "bin"),
      home: dirs.root,
      exitFile,
      extra: { ORBIT_OUTPUT: dirs.output },
      base: { PATH: "/bin:/usr/bin" },
    });
    const child = spawnProcess({
      cwd: dirs.root,
      log: dirs.log,
      env,
      command: ["/bin/sh", "-c", 'printf done > "$ORBIT_OUTPUT/result"'],
    });
    child.ref();
    expect(await once(child, "exit")).toEqual([0, null]);
    expect(readFileSync(join(dirs.output, "result"), "utf8")).toBe("done");
    expect(readFileSync(exitFile, "utf8").trim()).toBe("0");
  });

  it("groups fresh data by default and honors config and ORBIT_DATA in order", () => {
    const def = orbitPaths({ ORBIT_HOME: home });
    expect([def.data, def.dataSource, def.runs]).toEqual([
      join(home, "data"),
      "default",
      join(home, "data", "runs"),
    ]);
    expect(def.db).toBe(join(home, "orbit.db"));
    writeConfig(def.config, { dataDir: "/big/orbit" });
    const cfg = orbitPaths({ ORBIT_HOME: home });
    expect([cfg.data, cfg.dataSource, cfg.runs, cfg.bench, cfg.bundles]).toEqual([
      "/big/orbit",
      "config",
      "/big/orbit/runs",
      "/big/orbit/bench",
      "/big/orbit/cache/bundles",
    ]);
    // Small state stays in home.
    expect([cfg.db, cfg.auth]).toEqual([join(home, "orbit.db"), join(home, "auth.json")]);
    expect(orbitPaths({ ORBIT_HOME: home, ORBIT_DATA: "/env" })).toMatchObject({
      data: "/env",
      dataSource: "env",
    });
    expect(() => orbitPaths({ ORBIT_HOME: home, ORBIT_DATA: "rel" })).toThrow(/absolute/);
    writeFileSync(def.config, JSON.stringify({ dataDir: "relative" }));
    expect(() => readConfig(def.config)).toThrow(/absolute path/);
    writeFileSync(def.config, "{");
    expect(() => readConfig(def.config)).toThrow(/not valid JSON/);
  });
});

it("validates and retains the optional Docker concurrency policy", () => {
  const file = join(home, "concurrency.json");
  writeConfig(file, { dataDir: "/data/orbit", maxConcurrentDockerRuns: 20 });
  expect(readConfig(file)).toEqual({ dataDir: "/data/orbit", maxConcurrentDockerRuns: 20 });
  for (const limit of [0, -1, 1.5, "20", Number.MAX_SAFE_INTEGER + 1, null]) {
    writeFileSync(file, JSON.stringify({ maxConcurrentDockerRuns: limit }));
    expect(() => readConfig(file)).toThrow(/positive safe integer/);
  }
});

describe("folders", () => {
  it("accepts slash-separated names and nests by prefix", () => {
    for (const ok of ["", "rcb", "rcb/noskills", "ResearchClawBench/v1.2_a-b", "实验/一"])
      expect(Folder.safeParse(ok).success, ok).toBe(true);
    for (const bad of ["/rcb", "rcb/", "a//b", "../x", "a/./b", "a b", "a\\b"])
      expect(Folder.safeParse(bad).success, bad).toBe(false);
    expect(inFolder("rcb/noskills", "rcb")).toBe(true);
    expect(inFolder("rcb", "rcb")).toBe(true);
    expect(inFolder("rcbx", "rcb")).toBe(false);
    expect(inFolder("x", "")).toBe(true);
  });
});
