// Real daemon and SQLite, fixed resource probe. Manual Runs never execute.
import { execFile } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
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
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { Command } from "commander";
import { afterAll, expect, it, vi } from "vitest";
import { savedPlanFile } from "../src/bench/library/preparation-plan.ts";
import { registerConfig } from "../src/cli/config.ts";
import { connect } from "../src/cli/daemon.ts";
import { tryConnect } from "../src/client/index.ts";
import { ensureHome, orbitPaths, writeConfig } from "../src/config/paths.ts";
import { BenchJob, Lease, Trial } from "../src/contracts/index.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { prepareRunOutput } from "../src/runs/submission.ts";
import { Store } from "../src/store/index.ts";

const root = mkdtempSync(join(tmpdir(), "orbit-storage-daemon-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const options = {
  port: 0,
  probe: async () => ({
    node: "fixture",
    probedAt: new Date().toISOString(),
    gpus: [],
    gpuError: null,
    devices: [],
    cpu: { count: 4, load1: 0, busy: 0 },
    memory: { totalGB: 16, availableGB: 16 },
    disk: { path: root, totalGB: 100, freeGB: 100 },
  }),
};

function writeVersion16(file: string, lease?: Lease) {
  const store = new Store(file);
  try {
    if (lease) store.putLease(lease);
    store.db.exec(
      "DROP TABLE storage_root; DROP INDEX runs_pending_cleanup; PRAGMA user_version = 16",
    );
  } finally {
    store.close();
  }
}

async function history() {
  const parent = mkdtempSync(join(root, "fixture-"));
  const home = join(parent, "home");
  const data = join(parent, "external");
  const paths = orbitPaths({ ORBIT_HOME: home, ORBIT_DATA: data });
  const daemon = await startDaemon(paths, options);
  try {
    const { id } = await daemon.runs.submit({
      image: "fixture",
      manual: true,
      command: ["true"],
      resources: { cpus: 1, memGB: 1, gpus: 0 },
    });
    // Simulate a history that predates deferred output, with a retained artifact.
    prepareRunOutput(daemon.runs.dirs(id));
    writeFileSync(join(daemon.runs.dirs(id).output, "sample"), "original");
    return { paths, id };
  } finally {
    await daemon.stop();
  }
}

const setData = (home: string, dir: string, override?: string) =>
  promisify(execFile)(
    process.execPath,
    [join(import.meta.dirname, "../src/bin.ts"), "config", "data", dir],
    {
      env: { PATH: process.env.PATH, ORBIT_HOME: home, ORBIT_DATA: override },
    },
  );

it.each(["~/Orbit data", "~//Orbit data", "./~/Orbit data"])(
  "resolves %s without scattering new state under the current project",
  async (value) => {
    const user = mkdtempSync(join(root, "user-"));
    const cwd = join(user, "project");
    const home = join(user, ".orbit");
    mkdirSync(cwd);
    const literal = value.startsWith("./");
    const expected = literal ? join(cwd, "~", "Orbit data") : join(user, "Orbit data");
    const result = await promisify(execFile)(
      process.execPath,
      [join(import.meta.dirname, "../src/bin.ts"), "config", "data", value],
      { cwd, env: { PATH: process.env.PATH, HOME: user } },
    );
    expect(result.stdout).toContain(expected);
    expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).dataDir).toBe(expected);
    expect(readdirSync(expected)).toEqual([]);
    expect(readdirSync(cwd)).toEqual(literal ? ["~"] : []);
    expect(readdirSync(home)).toEqual(["config.json"]);
  },
);

it("creates a shadowed setting only on the first startup that selects it", async () => {
  const user = mkdtempSync(join(root, "override-"));
  const home = join(user, ".orbit");
  const saved = join(user, "saved", "future");
  const env = { ORBIT_HOME: home, ORBIT_DATA: join(user, "current") };
  const { stdout } = await setData(home, saved, env.ORBIT_DATA);
  expect(stdout).toContain("Unset ORBIT_DATA");
  expect(readdirSync(user)).toEqual([".orbit"]);
  expect(readdirSync(home)).toEqual(["config.json"]);
  const first = await startDaemon(orbitPaths(env), options);
  try {
    expect(readdirSync(env.ORBIT_DATA)).toEqual([]);
    expect(existsSync(join(user, "saved"))).toBe(false);
  } finally {
    await first.stop();
  }
  const selected = orbitPaths({ ORBIT_HOME: home });
  const next = await startDaemon(selected, options);
  try {
    expect((await (await tryConnect(selected))?.storage())?.data).toBe(saved);
    expect(readdirSync(saved)).toEqual([]);
    expect(statSync(saved).mode & 0o077).toBe(0);
  } finally {
    await next.stop();
  }
}, 30_000);

it("reads live storage without probing devices and leaves a blank installation movable", async () => {
  const home = mkdtempSync(join(root, "empty-"));
  const paths = orbitPaths({ ORBIT_HOME: home });
  const probe = vi.fn(options.probe);
  const daemon = await startDaemon(paths, { ...options, probe, tickMs: 60_000 });
  const next = join(home, "future");
  try {
    const client = await tryConnect(paths);
    if (!client) throw new Error("daemon unreachable");
    const before = probe.mock.calls.length;
    const status = await client.storage();
    expect(status).toMatchObject({
      home,
      data: paths.data,
      dataSource: "default",
      boundData: null,
      disk: { path: paths.data },
      stateCheck: { name: "orbit home" },
      dataCheck: { name: "orbit data" },
    });
    expect(probe).toHaveBeenCalledTimes(before);
    const anonymous = await fetch(`${daemon.url}/api/v1/storage`);
    expect(anonymous.status).toBe(401);
    expect(await anonymous.text()).not.toContain(home);
    await setData(home, next);
    expect(existsSync(next)).toBe(false);
    expect((await client.storage()).data).toBe(paths.data);
    expect(JSON.parse(readFileSync(paths.config, "utf8")).dataDir).toBe(next);
  } finally {
    await daemon.stop();
  }
  const moved = await startDaemon(orbitPaths({ ORBIT_HOME: home }), options);
  try {
    expect((await (await tryConnect(paths))?.storage())?.data).toBe(next);
    expect(readdirSync(next)).toEqual([]);
  } finally {
    await moved.stop();
  }
}, 30_000);

it("checks the live history before saving a data path and accepts equivalent aliases", async () => {
  const { paths, id } = await history();
  const next = join(paths.home, "other");
  const alias = join(paths.home, "linked");
  symlinkSync(paths.data, alias);
  const daemon = await startDaemon(paths, options);
  try {
    const client = await tryConnect(paths);
    if (!client) throw new Error("daemon unreachable");
    expect(await client.storage()).toMatchObject({
      data: paths.data,
      dataSource: "env",
      boundData: paths.data,
    });
    writeConfig(paths.config, { maxConcurrentDockerRuns: 2 });
    const saved = readFileSync(paths.config);
    for (const override of [undefined, paths.data]) {
      await expect(setData(paths.home, next, override)).rejects.toMatchObject({
        stderr: expect.stringMatching(/database uses.*ORBIT_HOME/),
      });
      expect(readFileSync(paths.config)).toEqual(saved);
      expect(existsSync(next)).toBe(false);
    }
    await setData(paths.home, alias);
    expect(JSON.parse(readFileSync(paths.config, "utf8"))).toEqual({
      dataDir: alias,
      maxConcurrentDockerRuns: 2,
    });
    expect((await client.get(id)).state).toBe("queued");
  } finally {
    await daemon.stop();
  }
}, 30_000);

it("distinguishes an older daemon from a failing storage check before updating config", async () => {
  const home = mkdtempSync(join(root, "legacy-response-"));
  const paths = orbitPaths({ ORBIT_HOME: home });
  const daemon = await startDaemon(paths, options);
  const request = globalThis.fetch;
  let reply = Response.json({ error: "temporarily unavailable" }, { status: 503 });
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((url, init) => {
    if (String(url).endsWith("/api/v1/storage")) return Promise.resolve(reply);
    return request(url, init);
  });
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const print = vi.spyOn(console, "log").mockImplementation(() => {});
  function configure(name: string) {
    const cli = new Command();
    registerConfig(cli, () => paths);
    return cli.parseAsync(["config", "data", join(home, name)], { from: "user" });
  }
  try {
    await expect(configure("new")).rejects.toThrow("Cannot check");
    reply = Response.json({});
    await expect(configure("new")).rejects.toThrow("Cannot check");
    reply = new Response("<!doctype html><title>Orbit</title>", {
      headers: { "content-type": "text/html; charset=utf-8" },
    });
    await expect(configure("new")).rejects.toThrow("Cannot check");
    expect(existsSync(paths.config)).toBe(false);
    reply = new Response('<!doctype html><title>Orbit</title><div id="root"></div>', {
      headers: { "content-type": "text/html; charset=utf-8" },
    });
    await configure("old-spa");
    expect(JSON.parse(readFileSync(paths.config, "utf8")).dataDir).toBe(join(home, "old-spa"));
    reply = Response.json({ error: "unknown endpoint" }, { status: 404 });
    await configure("old-api");
    expect(JSON.parse(readFileSync(paths.config, "utf8")).dataDir).toBe(join(home, "old-api"));
    expect(warn.mock.calls.filter(([s]) => String(s).includes("cannot verify"))).toHaveLength(2);
  } finally {
    fetch.mockRestore();
    warn.mockRestore();
    print.mockRestore();
    await daemon.stop();
  }
});

it.skipIf(process.geteuid?.() === 0)(
  "stops serving when the state disk turns read-only and retries just the metadata cleanup",
  async () => {
    const { paths, id } = await history();
    const daemon = await startDaemon(paths, options);
    const stopRuns = vi.spyOn(daemon.runs, "stop");
    const stopCluster = vi.spyOn(daemon.cluster, "stop");
    chmodSync(paths.home, 0o500);
    try {
      const pending = daemon.stop();
      expect(daemon.stop()).toBe(pending);
      const failure = await pending.catch((error: Error) => error);
      expect(daemon.server.listening).toBe(false);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain("ORBIT_HOME");
      expect(existsSync(paths.daemonLock)).toBe(true);
      expect(await tryConnect(paths)).toBeNull();
    } finally {
      chmodSync(paths.home, 0o700);
      await daemon.stop();
    }
    expect(stopRuns).toHaveBeenCalledOnce();
    expect(stopCluster).toHaveBeenCalledOnce();
    expect(existsSync(paths.daemonFile)).toBe(false);
    expect(existsSync(paths.daemonLock)).toBe(false);
    const restarted = await startDaemon(paths, options);
    try {
      await daemon.stop();
      expect((await tryConnect(paths))?.info.url).toBe(restarted.url);
      expect(restarted.runs.get(id)?.state).toBe("queued");
    } finally {
      await restarted.stop();
    }
  },
);

it.skipIf(process.geteuid?.() === 0)(
  "reports a permission error on an inaccessible empty disk without creating record folders",
  async () => {
    const dir = mkdtempSync(join(root, "unreadable-data-"));
    const paths = orbitPaths({ ORBIT_HOME: join(dir, "state"), ORBIT_DATA: join(dir, "data") });
    const daemon = await startDaemon(paths, options);
    try {
      const client = await tryConnect(paths);
      if (!client) throw new Error("daemon unreachable");
      chmodSync(paths.data, 0o000);
      const check = (await client.storage()).dataCheck;
      expect(check.ok).toBe(false);
      expect(check.detail).toMatch(/permission.*EACCES/i);
      expect(check.detail).not.toContain("Restore the original");
      chmodSync(paths.data, 0o700);
      expect((await client.storage()).dataCheck.ok).toBe(true);
      expect(readdirSync(paths.data)).toEqual([]);
    } finally {
      chmodSync(paths.data, 0o700);
      await daemon.stop();
    }
  },
);

it("prevents an existing client from following a replacement home on the same path", async () => {
  const parent = mkdtempSync(join(root, "active-home-"));
  const home = join(parent, "state");
  const moved = join(parent, "original");
  const other = join(parent, "replacement");
  const paths = orbitPaths({ ORBIT_HOME: home, ORBIT_DATA: join(parent, "bulk") });
  const daemon = await startDaemon(paths, { ...options, tickMs: 60_000 });
  try {
    const client = await tryConnect(paths);
    if (!client) throw new Error("daemon unreachable");
    const put = (name: string) =>
      client.authPut({ name, harness: "codex", kind: "api-key", secret: "synthetic" });
    await put("original");
    expect((await client.storage()).stateCheck.ok).toBe(true);
    const spec = {
      image: "fixture",
      manual: true,
      command: ["true"],
      resources: { cpus: 1, memGB: 1, gpus: 0 },
    };
    renameSync(home, moved);
    try {
      mkdirSync(home);
      const sentinel = '{"profiles":[]}';
      writeFileSync(paths.auth, sentinel);
      writeFileSync(paths.config, "invalid configuration in a different installation");
      await expect(client.authList()).rejects.toThrow("original ORBIT_HOME");
      await expect(put("replacement")).rejects.toThrow("original ORBIT_HOME");
      await expect(client.submit(spec)).rejects.toThrow("original ORBIT_HOME");
      expect((await client.storage()).stateCheck).toMatchObject({
        ok: false,
        detail: expect.stringContaining("original ORBIT_HOME"),
      });
      expect((await client.resources()).admission?.reason).toContain("ORBIT_HOME");
      expect(readFileSync(paths.auth, "utf8")).toBe(sentinel);
      expect(readdirSync(home).sort()).toEqual(["auth.json", "config.json"]);
      expect(readdirSync(paths.data)).toEqual([]);
    } finally {
      renameSync(home, other);
      renameSync(moved, home);
    }
    expect((await client.storage()).stateCheck.ok).toBe(true);
    expect(await client.authList()).toMatchObject([{ name: "original" }]);
    expect((await client.submit(spec)).state).toBe("queued");
  } finally {
    await daemon.stop();
  }
});

it("refuses a different disk before recovery, directory creation or permission repair", async () => {
  const { paths, id } = await history();
  const fallback = orbitPaths({ ORBIT_HOME: paths.home });
  await expect(startDaemon(fallback, options)).rejects.toThrow(/database uses.*ORBIT_DATA/);
  expect(existsSync(fallback.data)).toBe(false);
  const other = join(fallback.runs, id, "output");
  mkdirSync(other, { recursive: true });
  chmodSync(fallback.runs, 0o755);
  writeFileSync(join(other, "sample"), "unrelated");
  await expect(startDaemon(fallback, options)).rejects.toThrow(paths.data);
  expect(statSync(fallback.runs).mode & 0o777).toBe(0o755);
  expect(existsSync(paths.daemonFile)).toBe(false);
  expect(existsSync(paths.daemonLock)).toBe(false);
  const reopened = await startDaemon(paths, options);
  try {
    expect(reopened.runs.get(id)?.state).toBe("queued");
    expect(readFileSync(join(reopened.runs.dirs(id).output, "sample"), "utf8")).toBe("original");
    expect(readFileSync(join(other, "sample"), "utf8")).toBe("unrelated");
  } finally {
    await reopened.stop();
  }
});

it("requires the matching database when a Run survives on a separate disk", async () => {
  const { paths, id } = await history();
  const saved = join(paths.home, "saved.db");
  renameSync(paths.db, saved);
  await expect(startDaemon(paths, options)).rejects.toThrow(/existing records.*missing or empty/);
  expect(existsSync(paths.db)).toBe(false);
  expect(existsSync(paths.daemonFile)).toBe(false);
  expect(existsSync(paths.daemonLock)).toBe(false);
  renameSync(saved, paths.db);
  const restored = await startDaemon(paths, options);
  try {
    expect(restored.runs.get(id)?.state).toBe("queued");
    expect(readFileSync(join(restored.runs.dirs(id).output, "sample"), "utf8")).toBe("original");
  } finally {
    await restored.stop();
  }
});

it.each(["log", "metrics", "output", "tasks", "trial", "inputs"])(
  "recognizes legacy %s evidence before reusing an empty database",
  async (marker) => {
    const home = mkdtempSync(join(root, "legacy-records-"));
    const kind = ["log", "metrics", "output"].includes(marker) ? "runs" : "bench";
    const id = "20260930-104233-k3m9";
    const directory = join(home, kind, id);
    mkdirSync(directory, { recursive: true });
    if (marker === "log") writeFileSync(join(directory, "log.txt"), "");
    if (marker === "metrics" || marker === "output") {
      mkdirSync(join(directory, "orbit"));
      if (marker === "metrics") writeFileSync(join(directory, "orbit", "metrics.jsonl"), "");
      else mkdirSync(join(directory, "orbit", "output"));
    }
    if (marker === "tasks") writeFileSync(join(directory, "tasks.txt"), "example");
    if (marker === "trial") mkdirSync(join(directory, `${id}.00002`));
    if (marker === "inputs") mkdirSync(join(directory, `.inputs-${id}.00001`));
    const paths = orbitPaths({ ORBIT_HOME: home });
    expect(paths.dataSource).toBe("legacy");
    writeFileSync(paths.db, "");
    await expect(startDaemon(paths, options)).rejects.toThrow(/existing records.*missing or empty/);
    expect(statSync(paths.db).size).toBe(0);
    const db = new DatabaseSync(paths.db);
    db.exec("PRAGMA journal_mode = WAL; VACUUM");
    db.close();
    const header = readFileSync(paths.db);
    expect(header.length).toBeGreaterThan(0);
    await expect(startDaemon(paths, options)).rejects.toThrow(/existing records.*missing or empty/);
    expect(readFileSync(paths.db).equals(header)).toBe(true);
    expect(existsSync(`${paths.db}-wal`)).toBe(false);
    expect(existsSync(`${paths.db}-shm`)).toBe(false);
    expect(existsSync(join(home, "data"))).toBe(false);
  },
);

it.each(["v18.sqlite", "v6-7a758838-2d07-482d-aade-f582c8fd7995.sqlite"])(
  "does not silently start a new history beside %s",
  async (name) => {
    const home = mkdtempSync(join(root, "backup-only-"));
    const paths = orbitPaths({ ORBIT_HOME: home });
    const backups = `${paths.db}.backups`;
    mkdirSync(backups);
    const backup = join(backups, name);
    const db = new Store(backup);
    db.db.exec(`PRAGMA user_version = ${name.startsWith("v6-") ? 6 : 18}`);
    db.close();
    const contents = readFileSync(backup);
    await expect(startDaemon(paths, options)).rejects.toThrow(
      /missing or empty.*migration backups/,
    );
    expect(existsSync(paths.db)).toBe(false);
    const empty = new DatabaseSync(paths.db);
    empty.exec("VACUUM");
    empty.close();
    const header = readFileSync(paths.db);
    await expect(startDaemon(paths, options)).rejects.toThrow(
      /missing or empty.*migration backups/,
    );
    expect(readFileSync(paths.db).equals(header)).toBe(true);
    expect(existsSync(paths.data)).toBe(false);
    expect(readFileSync(backup).equals(contents)).toBe(true);
  },
);

it("accepts a new home on a data disk with unrelated files and empty record directories", async () => {
  const home = mkdtempSync(join(root, "empty-history-"));
  const paths = orbitPaths({ ORBIT_HOME: home, ORBIT_DATA: join(home, "selected") });
  const id = "20260930-104233-k3m9y6v5d0fj7ch2";
  mkdirSync(join(paths.runs, id), { recursive: true });
  writeFileSync(join(paths.runs, id, "notes.txt"), "unrelated");
  mkdirSync(join(paths.bench, id), { recursive: true });
  mkdirSync(join(paths.runs, "another-project"));
  writeFileSync(join(paths.runs, "another-project", "log.txt"), "untouched");
  const daemon = await startDaemon(paths, options);
  try {
    expect(readFileSync(join(paths.runs, "another-project", "log.txt"), "utf8")).toBe("untouched");
    expect(existsSync(paths.db)).toBe(true);
  } finally {
    await daemon.stop();
  }
});

it("does not recreate an unavailable disk, including the first startup after an upgrade", async () => {
  const { paths, id } = await history();
  writeVersion16(paths.db);
  const moved = `${paths.data}-unmounted`;
  renameSync(paths.data, moved);
  await expect(startDaemon(paths, options)).rejects.toThrow(/existing records.*missing/);
  expect(existsSync(paths.data)).toBe(false);
  mkdirSync(join(paths.runs, "unrelated"), { recursive: true });
  chmodSync(paths.runs, 0o755);
  await expect(startDaemon(paths, options)).rejects.toThrow(/does not match/);
  expect(statSync(paths.runs).mode & 0o777).toBe(0o755);
  expect(existsSync(`${paths.db}.backups`)).toBe(false);
  const untouched = new Store(paths.db, { readOnly: true });
  expect(untouched.db.prepare("PRAGMA user_version").get()?.user_version).toBe(16);
  untouched.close();
  renameSync(paths.data, `${moved}-unrelated`);
  renameSync(moved, paths.data);
  const reopened = await startDaemon(paths, options);
  await reopened.stop();
  const saved = new Store(paths.db, { readOnly: true });
  try {
    expect(saved.db.prepare("SELECT path FROM storage_root").get()?.path).toBe(paths.data);
    expect(saved.getRun(id)?.state).toBe("queued");
    expect(readdirSync(`${paths.db}.backups`)).toHaveLength(1);
  } finally {
    saved.close();
  }
});

it.each(["data", "runs", "bench"] as const)(
  "rolls the upgrade back if the %s directory changes during migration",
  async (kind) => {
    const { paths, id } = await history();
    mkdirSync(paths.bench, { recursive: true });
    const db = new Store(paths.db);
    db.db.exec(`DROP INDEX runs_registration; DROP INDEX runs_dispatch;
      DROP INDEX events_lifecycle; PRAGMA user_version = 18`);
    db.close();
    const dir = paths[kind];
    const saved = `${dir}-saved`;
    const onMigration = vi.fn(() => {
      renameSync(dir, saved);
      mkdirSync(dir);
      if (kind !== "bench") mkdirSync(join(paths.runs, id), { recursive: true });
      writeFileSync(join(dir, "other"), "unrelated");
    });
    await expect(startDaemon(paths, { ...options, onMigration })).rejects.toThrow(
      /changed or is unavailable/,
    );
    expect(onMigration).toHaveBeenCalledOnce();
    expect(existsSync(paths.daemonFile)).toBe(false);
    expect(existsSync(paths.daemonLock)).toBe(false);
    expect(readFileSync(join(dir, "other"), "utf8")).toBe("unrelated");
    for (const file of [paths.db, join(`${paths.db}.backups`, "v18.sqlite")]) {
      const intact = new DatabaseSync(file, { readOnly: true });
      expect(intact.prepare("PRAGMA user_version").get()?.user_version).toBe(18);
      expect(
        intact
          .prepare(
            "SELECT name FROM sqlite_schema WHERE name IN ('runs_dispatch', 'runs_registration', 'events_lifecycle')",
          )
          .all(),
      ).toEqual([]);
      intact.close();
    }
    renameSync(dir, `${dir}-replacement`);
    renameSync(saved, dir);
    const restored = await startDaemon(paths, options);
    try {
      expect(restored.runs.get(id)?.state).toBe("queued");
      expect(readFileSync(join(restored.runs.dirs(id).output, "sample"), "utf8")).toBe("original");
    } finally {
      await restored.stop();
    }
  },
);

it.skipIf(process.geteuid?.() === 0)(
  "rejects a missing data directory on a read-only disk before creating or upgrading state",
  async () => {
    const parent = mkdtempSync(join(root, "missing-data-"));
    const disk = join(parent, "disk");
    const paths = orbitPaths({
      ORBIT_HOME: join(parent, "state"),
      ORBIT_DATA: join(disk, "new", "data"),
    });
    mkdirSync(disk, { mode: 0o500 });
    try {
      const error = /Cannot prepare the data directory/;
      await expect(startDaemon(paths, options)).rejects.toThrow(error);
      expect(existsSync(paths.home)).toBe(false);
      await expect(connect(paths)).rejects.toThrow(error);
      expect(existsSync(paths.home)).toBe(false);
      mkdirSync(paths.home);
      writeVersion16(paths.db);
      await expect(startDaemon(paths, options)).rejects.toThrow(error);
      expect(existsSync(`${paths.db}.backups`)).toBe(false);
      const unchanged = new Store(paths.db, { readOnly: true });
      expect(unchanged.db.prepare("PRAGMA user_version").get()?.user_version).toBe(16);
      unchanged.close();
    } finally {
      chmodSync(disk, 0o700);
    }
  },
);

it("rejects invalid paths and sampling settings before upgrading an empty database", async () => {
  const home = mkdtempSync(join(root, "pre-migration-"));
  const paths = orbitPaths({ ORBIT_HOME: home });
  writeVersion16(paths.db);
  const file = join(home, "regular-file");
  writeFileSync(file, "untouched");
  const invalid = orbitPaths({ ORBIT_HOME: home, ORBIT_DATA: file });
  await expect(startDaemon(invalid, options)).rejects.toThrow(/not a directory/);
  const external = join(home, "external");
  mkdirSync(external);
  for (const kind of ["runs", "bench"] as const) {
    const selected = orbitPaths({ ORBIT_HOME: home, ORBIT_DATA: external });
    writeFileSync(selected[kind], "must stay intact");
    await expect(startDaemon(selected, options)).rejects.toThrow(/expected a directory/);
    renameSync(join(external, kind), join(external, `${kind}.original`));
    expect(readFileSync(join(external, `${kind}.original`), "utf8")).toBe("must stay intact");
  }
  writeFileSync(join(home, "sampling.json"), "{");
  await expect(startDaemon(paths, options)).rejects.toThrow(/sampling.json/);
  expect(existsSync(paths.data)).toBe(false);
  expect(existsSync(`${paths.db}.backups`)).toBe(false);
  expect(readFileSync(file, "utf8")).toBe("untouched");
  const untouched = new Store(paths.db, { readOnly: true });
  expect(untouched.db.prepare("PRAGMA user_version").get()?.user_version).toBe(16);
  untouched.close();
});

it.skipIf(process.geteuid?.() === 0).each(["data", "runs"] as const)(
  "reports a read-only %s directory before submission and keeps history readable",
  async (kind) => {
    const parent = mkdtempSync(join(root, "permissions-"));
    const paths = orbitPaths({
      ORBIT_HOME: join(parent, "state"),
      ORBIT_DATA: join(parent, "external"),
    });
    const daemon = await startDaemon(paths, { ...options, self: [process.execPath] });
    const input = {
      backend: "process" as const,
      manual: true,
      command: ["true"],
      resources: { cpus: 1, memGB: 1, gpus: 0 },
    };
    try {
      const client = await tryConnect(paths);
      if (!client) throw new Error("daemon unreachable");
      const existing = kind === "runs" ? await client.submit(input) : null;
      if (existing) writeFileSync(daemon.runs.dirs(existing.id).log, "still available");
      chmodSync(paths[kind], 0o555);
      const expected = `${paths[kind]} is not a writable directory`;
      expect((await client.storage()).dataCheck).toMatchObject({
        ok: false,
        detail: expect.stringContaining(expected),
      });
      expect((await client.check(input)).checks.find((c) => c.name === "output")).toMatchObject({
        ok: false,
        detail: expect.stringContaining(expected),
      });
      await expect(client.submit(input)).rejects.toMatchObject({
        status: 400,
        message: expect.stringContaining(expected),
      });
      if (existing) {
        expect((await client.logs(existing.id, 0)).text).toBe("still available");
        expect(readdirSync(paths.runs)).toEqual([existing.id]);
      } else expect(readdirSync(paths.data)).toEqual([]);
      chmodSync(paths[kind], 0o700);
      expect((await client.storage()).dataCheck.ok).toBe(true);
      expect((await client.submit(input)).state).toBe("queued");
    } finally {
      if (existsSync(paths[kind])) chmodSync(paths[kind], 0o700);
      await daemon.stop();
    }
  },
);

it("checks the actual mount on every restart and tolerates missing individual Runs", async () => {
  const { paths, id } = await history();
  const moved = `${paths.runs}-moved`;
  renameSync(paths.runs, moved);
  mkdirSync(paths.runs);
  await expect(startDaemon(paths, options)).rejects.toThrow(/does not match/);
  renameSync(join(moved, id), join(paths.runs, id));
  const store = new Store(paths.db);
  const run = store.getRun(id);
  if (!run) throw new Error("manual Run missing");
  store.putRun({ ...run, id: "absent", createdAt: "2099-01-01T00:00:00.000Z" });
  store.close();
  const daemon = await startDaemon(paths, options);
  await daemon.stop();
  expect(readdirSync(paths.runs)).toEqual([id]);
});

it.each([false, true])(
  "requires a matching mirror on a remote-only primary (synced=%s)",
  async (done) => {
    const { paths, id } = await history();
    const store = new Store(paths.db);
    const run = store.getRun(id);
    if (!run) throw new Error("manual Run missing");
    store.putRun({ ...run, state: "succeeded", cleanup: "done", node: "worker", remote: true });
    store.putSync({ runId: id, node: "worker", eventSeq: 0, confirmed: true, cancel: false, done });
    store.close();
    writeFileSync(join(paths.runs, id, "log.txt"), "mirrored output");
    const original = `${paths.data}-original`;
    renameSync(paths.data, original);
    mkdirSync(paths.data);
    await expect(startDaemon(paths, options)).rejects.toThrow(/does not match/);
    mkdirSync(paths.runs);
    symlinkSync(join(original, "runs", id), join(paths.runs, id));
    await expect(startDaemon(paths, options)).rejects.toThrow(/does not match/);
    renameSync(paths.data, `${paths.data}-replacement`);
    renameSync(original, paths.data);
    const daemon = await startDaemon(paths, options);
    try {
      const client = await tryConnect(paths);
      expect(await client?.logs(id, 0)).toMatchObject({ text: "mirrored output", eof: done });
      expect((await client?.get(id))?.recordSync).toBe(done ? "complete" : "pending");
    } finally {
      await daemon.stop();
    }
  },
);

it("does not accept a mirror as evidence of the local Run tree when both kinds exist", async () => {
  const { paths, id } = await history();
  const store = new Store(paths.db);
  const run = store.getRun(id);
  if (!run) throw new Error("manual Run missing");
  store.putRun({ ...run, id: "mirror", remote: true, node: "worker" });
  store.close();
  renameSync(join(paths.runs, id), join(paths.runs, "mirror"));
  await expect(startDaemon(paths, options)).rejects.toThrow(/does not match/);
});

it("does not create an export in the original data tree when the live data link changes", async () => {
  const { paths, id } = await history();
  const alias = `${paths.data}-alias`;
  const other = `${paths.data}-other`;
  mkdirSync(other);
  symlinkSync(paths.data, alias);
  const selected = orbitPaths({ ORBIT_HOME: paths.home, ORBIT_DATA: alias });
  const daemon = await startDaemon(selected, options);
  try {
    const client = await tryConnect(selected);
    if (!client) throw new Error("daemon unreachable");
    const dest = join(paths.runs, id, "orbit", "output", "review");
    await expect(client.exportFolder("", dest)).rejects.toThrow(/outside Orbit/);
    renameSync(alias, `${alias}-original`);
    symlinkSync(other, alias);
    await expect(client.exportFolder("", dest)).rejects.toThrow(/changed|unavailable/);
    expect(existsSync(dest)).toBe(false);
    expect(readdirSync(other)).toEqual([]);
  } finally {
    await daemon.stop();
  }
});

it.each(["data", "runs", "link"] as const)(
  "keeps records and unrelated files when the live %s directory changes",
  async (kind) => {
    const { paths, id } = await history();
    const store = new Store(paths.db);
    const run = store.getRun(id);
    if (!run) throw new Error("manual Run missing");
    store.putRun({
      ...run,
      state: "cancelled",
      cleanup: "done",
      endedAt: new Date().toISOString(),
    });
    store.close();
    const daemon = await startDaemon(paths, options);
    const tree = kind === "data" ? paths.data : paths.runs;
    const moved = `${tree}-moved`;
    try {
      renameSync(tree, moved);
      if (kind === "link") {
        mkdirSync(`${tree}-other`);
        symlinkSync(`${tree}-other`, tree);
      }
      const unrelated = join(paths.runs, id, "proof.txt");
      mkdirSync(join(paths.runs, id), { recursive: true });
      writeFileSync(unrelated, "unrelated");
      const client = await tryConnect(paths);
      if (!client) throw new Error("daemon unreachable");
      expect(await client.storage()).toMatchObject({
        boundData: paths.data,
        disk: null,
        dataCheck: { ok: false, detail: expect.stringContaining("original data disk") },
      });
      await expect(client.artifacts(id)).rejects.toThrow(/changed|unavailable/);
      await expect(daemon.runs.delete([id])).rejects.toThrow(/changed|unavailable/);
      expect(daemon.runs.get(id)?.state).toBe("cancelled");
      await expect(daemon.runs.submit(run.spec)).rejects.toThrow(/changed|unavailable/);
      expect(readdirSync(paths.runs)).toEqual([id]);
      expect(readFileSync(unrelated, "utf8")).toBe("unrelated");
      renameSync(tree, `${tree}-replacement`);
      renameSync(moved, tree);
      expect((await client.storage()).disk?.path).toBe(paths.data);
      expect(JSON.stringify(await client.artifacts(id))).toContain("sample");
      expect(readFileSync(join(daemon.runs.dirs(id).output, "sample"), "utf8")).toBe("original");
      expect(await daemon.runs.delete([id])).toEqual({ deleted: [id], leftovers: [] });
    } finally {
      await daemon.stop();
    }
  },
);

function openEvaluation(file: string, solveRunId: string | null = null) {
  const createdAt = "2026-01-01T00:00:00.000Z";
  const store = new Store(file);
  store.putJob(
    BenchJob.parse({
      id: "fixture",
      state: "running",
      createdAt,
      endedAt: null,
      spec: { benchmark: "fixture", tasks: ["task"], methods: [{ name: "empty", agent: "empty" }] },
    }),
  );
  store.putTrial(
    Trial.parse({
      id: "fixture.1",
      jobId: "fixture",
      task: "task",
      method: "empty",
      seed: 1,
      state: solveRunId ? "solving" : "pending",
      solveRunId,
      verifyRunId: null,
      outcome: null,
      createdAt,
      endedAt: null,
    }),
  );
  store.close();
}

it("reserves staging once for a legacy open evaluation with no staged inputs", async () => {
  const { paths, id } = await history();
  mkdirSync(paths.bench, { recursive: true });
  openEvaluation(paths.db, id);
  writeVersion16(paths.db);
  const staging = join(paths.bench, "fixture");
  const daemon = await startDaemon(paths, options);
  await daemon.stop();
  expect(readdirSync(staging)).toEqual([]);
  expect(readdirSync(`${paths.db}.backups`)).toEqual(["v16.sqlite"]);
  const reopened = await startDaemon(paths, options);
  await reopened.stop();
  renameSync(staging, `${staging}-moved`);
  await expect(startDaemon(paths, options)).rejects.toThrow(/bench\/fixture.*missing/);
});

it("requires the old flat layout to reserve missing staging before the first legacy Run", async () => {
  const home = mkdtempSync(join(root, "early-legacy-"));
  mkdirSync(join(home, "bench"));
  mkdirSync(join(home, "runs"));
  const paths = orbitPaths({ ORBIT_HOME: home });
  openEvaluation(paths.db);
  writeVersion16(paths.db);
  const other = orbitPaths({ ORBIT_HOME: home, ORBIT_DATA: join(root, "other-disk") });
  mkdirSync(other.bench, { recursive: true });
  await expect(startDaemon(other, options)).rejects.toThrow(/bench\/fixture.*missing/);
  expect(readdirSync(other.bench)).toEqual([]);
  expect(existsSync(`${paths.db}.backups`)).toBe(false);
  const daemon = await startDaemon(paths, options);
  await daemon.stop();
  expect(statSync(join(paths.bench, "fixture")).isDirectory()).toBe(true);
});

it("checks a legacy staging reservation again before committing the upgrade", async () => {
  const { paths, id } = await history();
  mkdirSync(paths.bench, { recursive: true });
  openEvaluation(paths.db, id);
  writeVersion16(paths.db);
  const staging = join(paths.bench, "fixture");
  await expect(
    startDaemon(paths, {
      ...options,
      onMigration: () => renameSync(staging, `${staging}-moved`),
    }),
  ).rejects.toThrow(/bench\/fixture.*missing/);
  const db = new DatabaseSync(paths.db, { readOnly: true });
  expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(16);
  db.close();
  expect(existsSync(staging)).toBe(false);
});

it.each(["task file", "staged mount", "link", "wrong disk", "missing linked Run"])(
  "does not fabricate legacy staging for a %s",
  async (kind) => {
    const { paths, id } = await history();
    mkdirSync(paths.bench, { recursive: true });
    openEvaluation(paths.db, id);
    writeVersion16(paths.db);
    const staging = join(paths.bench, "fixture");
    const db = new DatabaseSync(paths.db);
    if (kind === "task file")
      db.prepare("UPDATE bench_jobs SET doc = json_set(doc, '$.taskFile.sha256', ?)").run(
        "a".repeat(64),
      );
    if (kind === "staged mount")
      db.prepare("UPDATE runs SET doc = json_set(doc, '$.spec.mounts', json(?))").run(
        JSON.stringify([{ source: join(staging, "input"), target: "/input", mode: "ro" }]),
      );
    if (kind === "missing linked Run")
      db.exec(
        "UPDATE trials SET solve_run = 'absent', doc = json_set(doc, '$.solveRunId', 'absent')",
      );
    db.close();
    if (kind === "link") symlinkSync(join(paths.data, "missing"), staging);
    if (kind === "wrong disk") renameSync(join(paths.runs, id), join(paths.runs, "unrelated"));
    await expect(startDaemon(paths, options)).rejects.toThrow(/existing records.*missing/);
    expect(existsSync(staging)).toBe(false);
    expect(existsSync(`${paths.db}.backups`)).toBe(false);
  },
);

it("requires open evaluation directories before the first Run and binds only on startup success", async () => {
  const paths = orbitPaths({ ORBIT_HOME: mkdtempSync(join(root, "early-evaluation-")) });
  ensureHome(paths);
  openEvaluation(paths.db);
  await expect(startDaemon(paths, options)).rejects.toThrow(/bench\/fixture.*missing/);
  expect(existsSync(paths.bench)).toBe(false);
  mkdirSync(join(paths.bench, "fixture"), { recursive: true });
  writeFileSync(join(paths.home, "sampling.json"), "invalid json", { mode: 0o600 });
  await expect(startDaemon(paths, options)).rejects.toThrow(/sampling.json/);
  const untouched = new Store(paths.db, { readOnly: true });
  expect(untouched.db.prepare("SELECT path FROM storage_root").get()).toBeUndefined();
  untouched.close();
});

it("keeps private process plans reachable after changing the data path spelling", async () => {
  const home = mkdtempSync(join(root, "plan-"));
  const data = join(home, "volume");
  const link = join(home, "alias");
  mkdirSync(data);
  symlinkSync(data, link);
  const viaAlias = orbitPaths({ ORBIT_HOME: home, ORBIT_DATA: link });
  const direct = orbitPaths({ ORBIT_HOME: home, ORBIT_DATA: data });
  const daemon = await startDaemon(viaAlias, { ...options, self: [process.execPath] });
  const run = await daemon.runs
    .submit(
      {
        backend: "process",
        command: [process.execPath, "-e", ""],
        manual: true,
        snapshot: false,
        resources: { cpus: 1, memGB: 1, gpus: 0 },
      },
      { processPlan: { fixture: "original" } },
    )
    .finally(() => daemon.stop());
  const canonical = join(direct.runs, run.id, "process-plan.json");
  const original = join(viaAlias.runs, run.id, "process-plan.json");
  expect(run.spec.command.at(-1)).toBe(canonical);
  expect(savedPlanFile(viaAlias, run, "pull")).toBe(original);
  const legacy = { ...run, spec: { ...run.spec, command: ["fixture", original] } };
  expect(savedPlanFile(direct, legacy, "preparation")).toBe(canonical);
  renameSync(link, join(home, "previous"));
  mkdirSync(join(viaAlias.runs, run.id), { recursive: true });
  writeFileSync(original, "{}");
  expect(savedPlanFile(direct, legacy, "preparation")).toBeUndefined();
  const reopened = await startDaemon(direct, options);
  try {
    const record = reopened.runs.get(run.id);
    if (!record) throw new Error("missing manual Run");
    expect(savedPlanFile(direct, record, "pull")).toBe(canonical);
    expect(JSON.parse(readFileSync(canonical, "utf8"))).toEqual({ fixture: "original" });
    expect(record.state).toBe("queued");
  } finally {
    await reopened.stop();
  }
});

it.each(["default", "legacy", "external"])(
  "keeps a running daemon on its original home after its alias moves (%s data)",
  async (layout) => {
    const parent = mkdtempSync(join(root, "live-alias-"));
    const home = join(parent, "first");
    const alias = join(parent, "current");
    mkdirSync(home);
    if (layout === "legacy") mkdirSync(join(home, "runs"));
    symlinkSync(home, alias);
    const data = layout === "external" ? join(parent, "external") : undefined;
    const first = orbitPaths({ ORBIT_HOME: home, ORBIT_DATA: data });
    const linked = orbitPaths({ ORBIT_HOME: alias, ORBIT_DATA: data });
    const second = orbitPaths({ ORBIT_HOME: join(parent, "second") });
    mkdirSync(second.home);
    writeConfig(second.config, { maxConcurrentDockerRuns: 9 });
    const a = await startDaemon(linked, options);
    let b: Awaited<ReturnType<typeof startDaemon>> | undefined;
    try {
      try {
        const client = await tryConnect(linked);
        if (!client) throw new Error("missing first endpoint");
        renameSync(alias, join(parent, "previous"));
        symlinkSync(second.home, alias);
        b = await startDaemon(orbitPaths({ ORBIT_HOME: alias }), options);
        writeConfig(first.config, { maxConcurrentDockerRuns: 2 });
        await client.authPut({
          name: "fixture",
          harness: "codex",
          kind: "api-key",
          secret: "test",
        });
        expect(existsSync(first.auth)).toBe(true);
        expect(existsSync(second.auth)).toBe(false);
        expect((await client.resources()).admission?.maxConcurrentDockerRuns).toBe(2);
      } finally {
        await a.stop();
      }
      expect(existsSync(first.daemonFile)).toBe(false);
      expect(existsSync(first.daemonLock)).toBe(false);
      const current = await tryConnect(linked);
      if (!current) throw new Error("missing second endpoint");
      expect(await current.authList()).toEqual([]);
      expect((await current.resources()).admission?.maxConcurrentDockerRuns).toBe(9);
      const reopened = await startDaemon(first, options);
      try {
        const original = await tryConnect(first);
        expect(await original?.authList()).toMatchObject([{ name: "fixture" }]);
      } finally {
        await reopened.stop();
      }
    } finally {
      await b?.stop();
    }
  },
);

it("retains legacy Docker ownership until cleanup and never transfers active leases to a copied home", async () => {
  const parent = mkdtempSync(join(root, "linked-"));
  const home = join(parent, "home");
  const alias = join(parent, "link");
  const data = join(parent, "external");
  mkdirSync(home);
  symlinkSync(home, alias);
  const paths = orbitPaths({ ORBIT_HOME: alias, ORBIT_DATA: data });
  ensureHome(paths);
  const lease = Lease.parse({
    id: "test-lease",
    runId: "test-owner",
    node: "fixture",
    gpuIds: [],
    cpus: 1,
    memGB: 1,
    state: "active",
    createdAt: new Date().toISOString(),
    releasedAt: null,
  });
  writeVersion16(paths.db, lease);
  const direct = orbitPaths({ ORBIT_HOME: home, ORBIT_DATA: data });
  for (const start of [paths, direct]) {
    const daemon = await startDaemon(start, options);
    await daemon.stop();
    const saved = new Store(paths.db, { readOnly: true });
    try {
      expect(
        saved.db.prepare("SELECT state_path, owner_path FROM storage_root").get(),
      ).toMatchObject({ state_path: home, owner_path: alias });
      expect(saved.activeLeases()).toEqual([lease]);
    } finally {
      saved.close();
    }
  }
  expect(readdirSync(`${paths.db}.backups`)).toEqual(["v16.sqlite"]);
  const copy = orbitPaths({ ORBIT_HOME: join(parent, "copy"), ORBIT_DATA: data });
  mkdirSync(copy.home);
  copyFileSync(paths.db, copy.db);
  await expect(startDaemon(copy, options)).rejects.toThrow(/Active leases belong to/);
  expect(existsSync(copy.daemonFile)).toBe(false);
  renameSync(alias, join(parent, "previous-link"));
  symlinkSync(copy.home, alias);
  await expect(startDaemon(direct, options)).rejects.toThrow(/original ORBIT_HOME link/);
  const settled = new Store(direct.db);
  settled.putLease({ ...lease, state: "released", releasedAt: new Date().toISOString() });
  settled.close();
  const reopened = await startDaemon(direct, options);
  await reopened.stop();
  const fresh = new Store(direct.db, { readOnly: true });
  try {
    expect(fresh.db.prepare("SELECT owner_path FROM storage_root").get()?.owner_path).toBe(home);
  } finally {
    fresh.close();
  }
});

it("allows an empty database to move before the first Run or Job, without marker files", async () => {
  const home = mkdtempSync(join(root, "unused-"));
  const first = await startDaemon(orbitPaths({ ORBIT_HOME: home }), options);
  await first.stop();
  const paths = orbitPaths({ ORBIT_HOME: home, ORBIT_DATA: join(home, "volume") });
  const next = await startDaemon(paths, options);
  await next.stop();
  expect(readdirSync(paths.data)).toEqual([]);
  expect(readdirSync(join(home, "data"))).toEqual([]);
});
