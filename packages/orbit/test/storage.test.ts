import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { afterAll, expect, it, vi } from "vitest";
import { dataDirectories, ensureHome, orbitPaths, updateConfig } from "../src/config/paths.ts";
import { acquireProcessLock } from "../src/lib/lock.ts";

const root = mkdtempSync(join(tmpdir(), "orbit-storage-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const cli = (home: string, ...args: string[]) => configCommand(home, undefined, ...args);
const configCommand = (home: string, data: string | undefined, ...args: string[]) =>
  promisify(execFile)(
    process.execPath,
    [join(import.meta.dirname, "../src/bin.ts"), "config", ...args],
    { env: { PATH: process.env.PATH, ORBIT_HOME: home, ORBIT_DATA: data } },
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

it("distinguishes omitted config arguments from explicit empty strings", async () => {
  const home = join(root, "empty-arguments");
  expect((await cli(home, "data")).stdout.trim()).toBe(join(home, "data"));
  await expect(cli(home, "data", "")).rejects.toMatchObject({
    stderr: expect.stringContaining("config data requires a path"),
  });
  await expect(cli(home, "", join(root, "ignored"))).rejects.toMatchObject({
    stderr: expect.stringContaining('unknown config key ""'),
  });
  expect(existsSync(home)).toBe(false);
});

it("rejects a data path that climbs out of a linked directory onto a different disk", async () => {
  const user = join(root, "linked-parent");
  const home = join(user, ".orbit");
  const disk = join(root, "large-disk");
  mkdirSync(user);
  mkdirSync(join(disk, "old"), { recursive: true });
  symlinkSync(join(disk, "old"), join(user, "link"));
  const path = "link/../data";
  for (const value of [path, `~/${path}`, `${user}/${path}`]) {
    await expect(
      promisify(execFile)(
        process.execPath,
        [join(import.meta.dirname, "../src/bin.ts"), "config", "data", value],
        { cwd: user, env: { PATH: process.env.PATH, HOME: user, ORBIT_HOME: home } },
      ),
    ).rejects.toMatchObject({
      stderr: expect.stringMatching(/config data.*symbolic link.*absolute path/),
    });
  }
  expect(() => orbitPaths({ ORBIT_HOME: home, ORBIT_DATA: `${user}/link/old/../../data` })).toThrow(
    /ORBIT_DATA.*symbolic link.*absolute path/,
  );
  expect(readdirSync(user)).toEqual(["link"]);
  expect(readdirSync(disk)).toEqual(["old"]);
});

it("refuses to create a second history when a home path crosses a linked parent", async () => {
  const user = join(root, "logical");
  const disk = join(root, "physical");
  mkdirSync(user);
  mkdirSync(join(disk, "old"), { recursive: true });
  symlinkSync(join(disk, "old"), join(user, "link"));
  const ambiguous = `${user}/link/subdir/../../history`;
  for (const [key, value] of [
    ["ORBIT_HOME", "link/../history"],
    ["ORBIT_HOME", ambiguous],
    ["HOME", ambiguous],
  ] as const) {
    await expect(
      promisify(execFile)(
        process.execPath,
        [join(import.meta.dirname, "../src/bin.ts"), "config", "max-docker-runs", "2"],
        { cwd: user, env: { PATH: process.env.PATH, HOME: user, [key]: value } },
      ),
    ).rejects.toMatchObject({
      stderr: expect.stringMatching(new RegExp(`^orbit: ${key}.*symbolic link`)),
    });
  }
  expect(orbitPaths({ ORBIT_HOME: user, HOME: ambiguous }).home).toBe(user);
  expect(readdirSync(user)).toEqual(["link"]);
  expect(readdirSync(disk)).toEqual(["old"]);
});

it("keeps ordinary parent paths, equivalent links and the meaning of existing settings", async () => {
  const home = join(root, "saved-parent");
  const disk = join(root, "same-parent");
  mkdirSync(home);
  mkdirSync(join(disk, "old"), { recursive: true });
  symlinkSync(join(disk, "old"), join(disk, "link"));
  symlinkSync(join(disk, "old"), join(home, "link"));
  writeFileSync(join(home, "config.json"), JSON.stringify({ dataDir: `${home}/link/../data` }));
  expect(orbitPaths({ ORBIT_HOME: home }).data).toBe(join(home, "data"));
  const data = join(disk, "data");
  expect(orbitPaths({ ORBIT_HOME: `${disk}/link/../data` }).home).toBe(data);
  expect(orbitPaths({ ORBIT_HOME: "", HOME: `${disk}/old/..` }).home).toBe(join(disk, ".orbit"));
  await cli(home, "data", `${disk}/old/../data`);
  expect(readdirSync(data)).toEqual([]);
  expect(orbitPaths({ ORBIT_HOME: home, ORBIT_DATA: `${disk}/link/../data` }).data).toBe(data);
});

it.each(["", "relative/home"])(
  "never creates state in the working directory for HOME=%j",
  async (value) => {
    const cwd = mkdtempSync(join(root, "bad-home-"));
    const invoke = (args: string[], home?: string) =>
      promisify(execFile)(process.execPath, [join(import.meta.dirname, "../src/bin.ts"), ...args], {
        cwd,
        env: { PATH: process.env.PATH, HOME: value, ORBIT_HOME: home },
      });
    await expect(invoke(["config", "--json"])).rejects.toMatchObject({
      stderr: expect.stringMatching(/^orbit: HOME.*absolute.*ORBIT_HOME/),
    });
    expect((await invoke(["--version"])).stdout.trim()).toMatch(/^\d+\./);
    expect((await invoke(["--help"])).stdout).toContain("Usage:");
    const explicit = join(root, "chosen-home");
    expect(JSON.parse((await invoke(["config", "--json"], explicit)).stdout).home).toBe(explicit);
    expect(readdirSync(cwd)).toEqual([]);
  },
);

it("leaves default settings unmaterialized and preserves private settings on repeated writes", async () => {
  const home = join(root, "same-config");
  const file = join(home, "config.json");
  await cli(home, "max-docker-runs", "unlimited");
  expect(existsSync(home)).toBe(false);
  mkdirSync(home);
  await cli(home, "max-docker-runs", "unlimited");
  expect(readdirSync(home)).toEqual([]);
  const data = join(root, "same-config-bulk");
  const original = JSON.stringify({ dataDir: data, maxConcurrentDockerRuns: 4, extra: 1 });
  writeFileSync(file, original, { mode: 0o600 });
  const before = statSync(file, { bigint: true });
  await cli(home, "max-docker-runs", "4");
  await cli(home, "data", data);
  expect(statSync(file, { bigint: true })).toMatchObject({
    ino: before.ino,
    ctimeNs: before.ctimeNs,
  });
  expect(readFileSync(file, "utf8")).toBe(original);
  expect(readdirSync(data)).toEqual([]);
  chmodSync(file, 0o644);
  await cli(home, "max-docker-runs", "4");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(JSON.parse(original));
  expect(readdirSync(home)).toEqual(["config.json"]);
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

it.each(["same", "different"])("checks the %s home after waiting for a config lock", (target) => {
  const dir = mkdtempSync(join(root, "busy-config-"));
  const first = join(dir, "first");
  const second = join(dir, "second");
  const home = join(dir, "current");
  for (const path of [first, second]) {
    mkdirSync(path);
    writeFileSync(join(path, "config.json"), "{}");
  }
  symlinkSync(first, home);
  symlinkSync(target === "same" ? first : second, join(dir, "next"));
  const paths = orbitPaths({ ORBIT_HOME: home });
  const release = acquireProcessLock(join(first, "config.json.lock"));
  // Switch the link during real lock contention without relying on wall-clock timing.
  const wait = vi.spyOn(Atomics, "wait").mockImplementationOnce(() => {
    renameSync(join(dir, "next"), home);
    release();
    return "ok";
  });
  const data = join(dir, "bulk");
  const save = () =>
    updateConfig(paths, (config) => {
      mkdirSync(data);
      config.dataDir = data;
    });
  try {
    if (target === "same") save();
    else expect(save).toThrow(/ORBIT_HOME changed/);
    expect(wait).toHaveBeenCalledOnce();
  } finally {
    wait.mockRestore();
    release();
  }
  expect(existsSync(data)).toBe(target === "same");
  expect(JSON.parse(readFileSync(join(first, "config.json"), "utf8"))).toEqual(
    target === "same" ? { dataDir: data } : {},
  );
  expect(readFileSync(join(second, "config.json"), "utf8")).toBe("{}");
  for (const path of [first, second]) expect(readdirSync(path)).toEqual(["config.json"]);
});

it("releases the original lock if the state directory moves before config publication", () => {
  const home = join(root, "moving");
  const original = join(root, "moved");
  mkdirSync(home);
  const paths = orbitPaths({ ORBIT_HOME: home });
  expect(() =>
    updateConfig(paths, (config) => {
      renameSync(home, original);
      mkdirSync(home);
      config.maxConcurrentDockerRuns = 2;
    }),
  ).toThrow(/ORBIT_HOME changed/);
  expect(readdirSync(original)).toEqual([]);
  expect(readdirSync(home)).toEqual([]);
  rmSync(home, { recursive: true });
  renameSync(original, home);
  updateConfig(paths, (config) => {
    config.maxConcurrentDockerRuns = 3;
  });
  expect(JSON.parse(readFileSync(paths.config, "utf8"))).toEqual({ maxConcurrentDockerRuns: 3 });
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

it.each(["bundles", "manifest-tasks"])("ignores a cache parent link when detecting %s", (kind) => {
  const home = join(root, `compatibility-${kind}`);
  const data = join(home, "data");
  mkdirSync(join(data, "runs"), { recursive: true });
  symlinkSync(join(data, "cache"), join(home, "cache"));
  expect(orbitPaths({ ORBIT_HOME: home }).dataSource).toBe("default");
  mkdirSync(join(data, "cache", kind), { recursive: true });
  const paths = orbitPaths({ ORBIT_HOME: home });
  expect(paths).toMatchObject({ data, dataSource: "default" });
  expect(() => ensureHome(paths)).not.toThrow();
});

it("does not choose a layout on the strength of a disposable task cache", () => {
  const home = join(root, "disposable-only");
  mkdirSync(join(home, "cache", "manifest-tasks"), { recursive: true });
  const paths = orbitPaths({ ORBIT_HOME: home });
  expect(paths.dataSource).toBe("default");
  ensureHome(paths);
  mkdirSync(join(paths.data, "runs"));
  expect(orbitPaths({ ORBIT_HOME: home }).data).toBe(paths.data);
});

it("preserves damaged UTF-8 and rejects paths that cannot round-trip through the filesystem", async () => {
  const home = mkdtempSync(join(root, "encoding-"));
  const file = join(home, "config.json");
  const data = join(home, "must-not-exist");
  for (const raw of [
    Buffer.from('{"dataDir":"/fixture/\xff"}', "latin1"),
    Buffer.from('{"future":"private-\xff"}', "latin1"),
    Buffer.from('{"dataDir":"/fixture/\\ud800"}'),
    Buffer.from('{"dataDir":"/fixture/\\u0000"}'),
  ]) {
    writeFileSync(file, raw, { mode: 0o600 });
    const before = statSync(file, { bigint: true });
    for (const args of [["--json"], ["max-docker-runs", "4"], ["data", data]]) {
      await expect(cli(home, ...args)).rejects.toMatchObject({
        stderr: expect.stringMatching(
          /^orbit: [^\n]+config\.json: (expected valid UTF-8|dataDir must be a valid absolute path without NUL characters)\n$/,
        ),
        stdout: "",
      });
    }
    expect(readFileSync(file)).toEqual(raw);
    expect(statSync(file, { bigint: true }).ctimeNs).toBe(before.ctimeNs);
    expect(readdirSync(home)).toEqual(["config.json"]);
  }
  const literal = join(home, "目录-�-🛰");
  writeFileSync(file, JSON.stringify({ dataDir: literal, extra: "�" }));
  await cli(home, "max-docker-runs", "2");
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
    dataDir: literal,
    extra: "�",
    maxConcurrentDockerRuns: 2,
  });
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
  const unused = join(root, "must-not-exist");
  await expect(cli(linkHome, "data", unused)).rejects.toMatchObject({
    stderr: expect.stringContaining(`${paths.config}: edit the linked configuration`),
  });
  expect(existsSync(unused)).toBe(false);
});

it("rejects data paths that would occupy a state file or a temporary directory", async () => {
  const home = join(root, "reserved");
  for (const target of ["config.json", "orbit.db/inside", "tmp/work"]) {
    await expect(cli(home, "data", join(home, target))).rejects.toMatchObject({
      stderr: expect.stringContaining("reserved"),
    });
  }
  expect(existsSync(home)).toBe(false);
  const env = orbitPaths({ ORBIT_HOME: home, ORBIT_DATA: join(home, "daemon.json") });
  expect(() => ensureHome(env)).toThrow(/reserved/);
  expect(existsSync(home)).toBe(false);
});

it.skipIf(process.getuid?.() === 0)(
  "leaves the home uncreated when the selected data disk is read-only",
  async () => {
    const parent = join(root, "new-settings");
    const home = join(parent, "orbit");
    const disk = join(root, "read-only-disk");
    const data = join(disk, "data");
    mkdirSync(disk, { mode: 0o500 });
    try {
      await expect(cli(home, "data", data)).rejects.toMatchObject({ code: 1 });
      expect(existsSync(parent)).toBe(false);
      expect(existsSync(data)).toBe(false);
    } finally {
      chmodSync(disk, 0o700);
    }
    await cli(home, "data", data);
    expect(readdirSync(home)).toEqual(["config.json"]);
    expect(readdirSync(data)).toEqual([]);
  },
);

it.each(["runs", "bench"])(
  "rejects a conflicting %s entry before creating a home or replacing a valid data setting",
  async (tree) => {
    const home = join(root, `conflict-${tree}`);
    const data = join(root, `target-${tree}`);
    const previous = join(root, `previous-${tree}`);
    mkdirSync(data);
    mkdirSync(previous);
    const entry = join(data, tree);
    if (tree === "runs") writeFileSync(entry, "user file");
    else symlinkSync(previous, entry);
    const error = { stderr: expect.stringContaining(`${entry}: expected a directory`) };
    await expect(cli(home, "data", relative(process.cwd(), data))).rejects.toMatchObject(error);
    expect(existsSync(home)).toBe(false);

    mkdirSync(home);
    const saved = JSON.stringify({ dataDir: previous, extra: "keep" });
    writeFileSync(join(home, "config.json"), saved);
    await expect(configCommand(home, join(root, "override"), "data", data)).rejects.toMatchObject(
      error,
    );
    expect(readFileSync(join(home, "config.json"), "utf8")).toBe(saved);
    expect(readdirSync(previous)).toEqual([]);
    if (tree === "runs") expect(readFileSync(entry, "utf8")).toBe("user file");
  },
);

it("checks reserved names through a linked home and the nearest existing ancestor", async () => {
  const home = join(root, "state-alias");
  const target = join(root, "real-home");
  mkdirSync(target);
  symlinkSync(target, home);
  await expect(cli(home, "data", join(target, "orbit.db", "child"))).rejects.toMatchObject({
    stderr: expect.stringContaining("reserved"),
  });
  expect(readdirSync(target)).toEqual([]);
  const scratch = join(home, "tmp");
  mkdirSync(scratch);
  const link = join(root, "scratch-link");
  symlinkSync(scratch, link);
  expect(() => ensureHome(orbitPaths({ ORBIT_HOME: home, ORBIT_DATA: join(link, "new") }))).toThrow(
    /reserved/,
  );
  expect(readdirSync(scratch)).toEqual([]);
});

it("shows a saved directory shadowed by the environment and warns before switching away", async () => {
  const home = join(root, "shadowed");
  const data = join(root, "persistent");
  const override = join(root, "override");
  const next = join(root, "next");
  mkdirSync(join(data, "runs", "fixture"), { recursive: true });
  await cli(home, "data", data);
  expect(JSON.parse((await configCommand(home, override, "--json")).stdout)).toMatchObject({
    data: override,
    dataSource: "env",
    configuredData: data,
  });
  expect((await configCommand(home, override)).stdout).toContain(`saved data  ${data}`);
  expect(existsSync(override)).toBe(false);
  const result = await configCommand(home, override, "data", next);
  expect(result.stdout).toContain(`Existing data stays in ${data}`);
  expect(result.stdout).toContain("ORBIT_DATA still takes precedence");
  expect(result.stdout).toContain(override);
  expect(result.stdout).not.toContain("check the existing database");
  expect((await cli(home, "data")).stdout.trim()).toBe(next);
  expect(existsSync(next)).toBe(false);
  expect(existsSync(override)).toBe(false);
  expect(readdirSync(join(data, "runs"))).toEqual(["fixture"]);
});

it("keeps the data root out of disposable Run and Job directories, including physical aliases", async () => {
  const home = join(root, "subtrees");
  const data = join(root, "permanent");
  const alias = join(root, "run-alias");
  const run = join(data, "runs", "fixture");
  mkdirSync(run, { recursive: true });
  symlinkSync(run, alias);
  await cli(home, "data", data);
  for (const target of [
    join(run, "nested"),
    join(alias, "other"),
    join(data, "bench", "job"),
    join(data, "agent-versions", "fixture", "1.0.0", "nested"),
  ]) {
    await expect(
      configCommand(home, join(root, "other-disk"), "data", target),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining("reserved"),
    });
    expect(() => ensureHome(orbitPaths({ ORBIT_HOME: home, ORBIT_DATA: target }))).toThrow(
      /reserved/,
    );
    expect(existsSync(target)).toBe(false);
  }
  expect((await cli(home, "data")).stdout.trim()).toBe(data);
  expect(readdirSync(run)).toEqual([]);
});

it.each(["runs", "bench", "agent-versions"])(
  "protects the state home from deletion under %s, including aliases",
  async (kind) => {
    const parent = mkdtempSync(join(root, "inside-"));
    const data = join(parent, "data");
    const reserved = join(data, kind, "fixture");
    const alias = join(parent, "linked");
    mkdirSync(reserved, { recursive: true });
    symlinkSync(reserved, alias);
    for (const home of [join(reserved, "home"), join(alias, "home")]) {
      expect(() => ensureHome(orbitPaths({ ORBIT_HOME: home, ORBIT_DATA: data }))).toThrow(
        /reserved.*ORBIT_HOME/,
      );
      await expect(cli(home, "data", data)).rejects.toMatchObject({
        stderr: expect.stringMatching(/reserved.*ORBIT_HOME/),
      });
      expect(existsSync(home)).toBe(false);
    }
    expect(readdirSync(reserved)).toEqual([]);
  },
);

it.each(["max-docker-runs", "data"])(
  "rejects config %s before writing under active or saved managed roots",
  async (key) => {
    const parent = mkdtempSync(join(root, "protected-config-"));
    const data = join(parent, "data");
    const reserved = join(data, "runs", "fixture");
    const alias = join(parent, "alias");
    const target = join(parent, "new");
    const value = key === "data" ? target : "2";
    const error = { stderr: expect.stringMatching(/reserved.*ORBIT_HOME/) };
    mkdirSync(reserved, { recursive: true });
    symlinkSync(reserved, alias);
    const home = join(alias, "state");
    await expect(configCommand(home, data, key, value)).rejects.toMatchObject(error);
    expect(readdirSync(reserved)).toEqual([]);

    mkdirSync(home);
    const saved = JSON.stringify({ dataDir: data, extra: "keep" });
    writeFileSync(join(home, "config.json"), saved);
    const override = join(parent, "override");
    expect(() => ensureHome(orbitPaths({ ORBIT_HOME: home, ORBIT_DATA: override }))).toThrow(
      /reserved.*ORBIT_HOME/,
    );
    await expect(configCommand(home, override, key, value)).rejects.toMatchObject(error);
    expect(readFileSync(join(home, "config.json"), "utf8")).toBe(saved);
    expect(readdirSync(home)).toEqual(["config.json"]);
    expect(existsSync(override)).toBe(false);
    expect(existsSync(target)).toBe(false);
  },
);

it("allows an independent state directory next to the managed subtrees", () => {
  const data = join(root, "sibling-layout");
  const home = join(data, "config", "personal");
  const paths = orbitPaths({ ORBIT_DATA: data, ORBIT_HOME: home });
  ensureHome(paths);
  expect(readdirSync(data)).toEqual(["config"]);
  expect(readdirSync(home)).toEqual([]);
});

it("waits for daemon validation before creating a new directory for an existing database", async () => {
  const home = join(root, "database-present");
  mkdirSync(home);
  writeFileSync(join(home, "orbit.db"), "offline fixture");
  const next = join(root, "unseen-root", "runs", "fixture", "new");
  const result = await cli(home, "data", next);
  expect(result.stdout).toContain("check the existing database");
  expect(existsSync(join(root, "unseen-root"))).toBe(false);
  expect((await cli(home, "data")).stdout.trim()).toBe(next);
  expect(readFileSync(join(home, "orbit.db"), "utf8")).toBe("offline fixture");
});

it.skipIf(process.getuid?.() === 0)(
  "lets an accessible override repair an inaccessible previous setting",
  async () => {
    const home = join(root, "lost-disk");
    const disk = join(root, "inaccessible");
    const old = join(disk, "old");
    const next = join(root, "available");
    await cli(home, "data", old);
    chmodSync(disk, 0);
    try {
      expect(JSON.parse((await configCommand(home, next, "--json")).stdout)).toMatchObject({
        configuredData: old,
        data: next,
      });
      await configCommand(home, next, "max-docker-runs", "2");
      const change = await cli(home, "data", next);
      expect(change.stderr).toContain("Cannot inspect the previous directory");
      expect((await cli(home, "data")).stdout.trim()).toBe(next);
    } finally {
      chmodSync(disk, 0o700);
    }
  },
);

it("keeps recovery commands usable when the next startup configuration is invalid", async () => {
  const home = join(root, "recovery");
  mkdirSync(home);
  const config = join(home, "config.json");
  writeFileSync(config, "{");
  const run = (...args: string[]) =>
    promisify(execFile)(process.execPath, [join(import.meta.dirname, "../src/bin.ts"), ...args], {
      env: { PATH: process.env.PATH, ORBIT_HOME: home },
    });
  expect((await run("--version")).stdout.trim()).toMatch(/^\d+\./);
  expect((await run("daemon", "--help")).stdout).toContain("--stop");
  expect((await run("daemon", "--stop")).stdout).toContain("not running");
  await expect(run("ps")).rejects.toMatchObject({
    stderr: expect.stringContaining("not valid JSON"),
  });
  expect(readdirSync(home)).toEqual(["config.json"]);
  expect(readFileSync(config, "utf8")).toBe("{");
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

it("reports a file or broken link in the data path before creating a home", async () => {
  const home = join(root, "not-created");
  const file = join(root, "user-file");
  const link = join(root, "lost-link");
  writeFileSync(file, "keep");
  symlinkSync(join(root, "missing"), link);
  for (const data of [file, join(file, "nested"), link, join(link, "nested")]) {
    const error = { stderr: expect.stringMatching(/not a directory/) };
    await expect(configCommand(home, data, "--json")).rejects.toMatchObject(error);
    await expect(cli(home, "data", data)).rejects.toMatchObject(error);
  }
  expect(existsSync(home)).toBe(false);
  expect(readFileSync(file, "utf8")).toBe("keep");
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
