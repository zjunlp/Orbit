import { execFile } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  watch,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { tryConnect } from "../src/client/index.ts";
import { readDaemonInfo, trimDaemonLog } from "../src/config/daemon-info.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { acquireProcessLock } from "../src/lib/lock.ts";
import { Store } from "../src/store/index.ts";

const cli = join(import.meta.dirname, "../src/bin.ts");

function fixtureEnv(home: string) {
  return { PATH: process.env.PATH, HOME: home, ORBIT_HOME: home, ORBIT_PORT: "0" };
}

it.skipIf(process.geteuid?.() === 0)(
  "explains a read-only home without exposing temporary lock names",
  async () => {
    const home = mkdtempSync(join(tmpdir(), "orbit-readonly-home-"));
    const run = (args: string[]) =>
      promisify(execFile)(process.execPath, [cli, ...args], {
        env: fixtureEnv(home),
        timeout: 6000,
      });
    try {
      chmodSync(home, 0o500);
      const { stdout } = await run(["config", "--json"]);
      expect(stdout).toContain(home);
      for (const args of [["ps"], ["daemon"], ["config", "max-docker-runs", "2"]]) {
        const result = await run(args).catch((error) => error);
        expect(result).toMatchObject({ code: 1, stderr: expect.stringContaining("ORBIT_HOME") });
        expect(result.stderr).toContain("directory permissions");
        expect(result.stderr).not.toContain(".lock.");
      }
      expect(readdirSync(home)).toEqual([]);
    } finally {
      chmodSync(home, 0o700);
      rmSync(home, { recursive: true, force: true });
    }
  },
  15_000,
);

it.each(["same", "different"])(
  "checks a link to a %s home while waiting for the daemon startup lock",
  async (target) => {
    const dir = mkdtempSync(join(tmpdir(), "orbit-startup-link-"));
    const first = join(dir, "first");
    const second = join(dir, "second");
    const alias = join(dir, "current");
    const next = join(dir, "next");
    for (const home of [first, second]) {
      mkdirSync(home);
      // Even an incorrect launch stops before serving HTTP or probing devices.
      writeFileSync(join(home, "sampling.json"), "{");
    }
    symlinkSync(first, alias);
    symlinkSync(target === "same" ? first : second, next);
    const entry = join(dir, "fixture.mjs");
    writeFileSync(
      entry,
      `
      import { connect } from ${JSON.stringify(new URL("../src/cli/daemon.ts", import.meta.url).href)};
      if (process.argv[2] === "daemon") {
        await import(${JSON.stringify(new URL("../src/bin.ts", import.meta.url).href)});
      } else {
        const pending = connect();
        setTimeout(() => console.log("waiting"), 300);
        await pending;
      }
      `,
    );
    const release = acquireProcessLock(join(first, "daemon.spawn.lock"));
    const candidates = new Set<string>();
    const watcher = watch(first, (_, name) => {
      if (name?.startsWith("daemon.spawn.lock.")) candidates.add(name);
    });
    try {
      const run = promisify(execFile)(process.execPath, [entry], {
        env: fixtureEnv(alias),
        timeout: 12_000,
      });
      run.child.stdout?.once("data", () => {
        watcher.close();
        renameSync(next, alias);
        release();
      });
      const error = target === "same" ? "Cannot read sampling settings" : "ORBIT_HOME changed";
      await expect(run).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining(error) });
      expect(candidates.size).toBe(0);
      expect(existsSync(next)).toBe(false);
      expect(readdirSync(second)).toEqual(["sampling.json"]);
      expect(readdirSync(first).sort()).toEqual(
        target === "same" ? ["daemon.log", "sampling.json"] : ["sampling.json"],
      );
    } finally {
      watcher.close();
      release();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  15_000,
);

it("checks the selected home again inside a newly spawned daemon", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orbit-startup-child-"));
  const first = join(dir, "first");
  const second = join(dir, "second");
  const alias = join(dir, "current");
  const next = join(dir, "next");
  const entry = join(dir, "fixture.mjs");
  try {
    for (const home of [first, second]) {
      mkdirSync(home);
      writeFileSync(join(home, "sampling.json"), "{");
    }
    symlinkSync(first, alias);
    symlinkSync(second, next);
    writeFileSync(
      entry,
      `
      import { renameSync } from 'node:fs';
      import { connect } from ${JSON.stringify(new URL("../src/cli/daemon.ts", import.meta.url).href)};
      if (process.argv[2] === 'daemon') {
        renameSync(${JSON.stringify(next)}, ${JSON.stringify(alias)});
        await import(${JSON.stringify(new URL("../src/bin.ts", import.meta.url).href)});
      } else {
        await connect();
      }
    `,
    );
    const run = promisify(execFile)(process.execPath, [entry], { env: fixtureEnv(alias) });
    await expect(run).rejects.toMatchObject({
      stderr: expect.stringContaining("ORBIT_HOME changed"),
    });
    // The parent may have detected the switch before the child opened its settings.
    await expect
      .poll(() => readFileSync(join(first, "daemon.log"), "utf8"), { timeout: 5000 })
      .toContain("ORBIT_HOME changed");
    expect(readdirSync(first).sort()).toEqual(["daemon.log", "sampling.json"]);
    expect(readdirSync(second)).toEqual(["sampling.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);

it("concurrent CLI auto-starts attach to one daemon in a temporary home", async () => {
  const home = mkdtempSync(join(tmpdir(), "orbit-autostart-"));
  const paths = orbitPaths({ ORBIT_HOME: home });
  const entry = join(home, "fixture.mjs");
  writeFileSync(
    entry,
    `
    import { appendFileSync, writeFileSync } from 'node:fs';
    import { connect } from ${JSON.stringify(new URL("../src/cli/program.ts", import.meta.url).href)};
    import { startDaemon } from ${JSON.stringify(new URL("../src/daemon/server.ts", import.meta.url).href)};
    import { orbitPaths } from ${JSON.stringify(new URL("../src/config/paths.ts", import.meta.url).href)};
    const paths = orbitPaths();
    if (process.argv[2] === 'daemon') {
      process.once('disconnect', () => writeFileSync(paths.home + '/disconnected', 'done'));
      appendFileSync(paths.home + '/starts', 'started\\n');
      await new Promise(r => setTimeout(r, 200));
      const d = await startDaemon(paths, { port: 0, probe: async () => ({
        node: 'fixture', probedAt: new Date().toISOString(), gpus: [], gpuError: null,
        cpu: { count: 1, load1: 0, busy: 0 }, memory: { totalGB: 1, availableGB: 1 },
        disk: { path: paths.home, totalGB: 1, freeGB: 1 }
      }) });
      process.once('SIGTERM', async () => {
        await new Promise(r => setTimeout(r, 350));
        await d.stop();
        writeFileSync(paths.home + '/stopped', 'done');
      });
    } else {
      console.log((await (await connect(paths)).health()).pid);
    }
  `,
  );
  try {
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        promisify(execFile)(process.execPath, [entry], {
          env: { ...fixtureEnv(home), ORBIT_DATA: home },
          timeout: 15000,
        }),
      ),
    );
    const pids = results.map((r) => Number(r.stdout.trim()));
    expect(new Set(pids).size).toBe(1);
    expect(pids[0]).toBe(readDaemonInfo(paths)?.pid);
    await expect.poll(() => existsSync(join(home, "disconnected"))).toBe(true);
    expect(readFileSync(join(home, "starts"), "utf8")).toBe("started\n");
    expect(existsSync(join(home, "daemon.spawn.lock"))).toBe(false);
    const copy = orbitPaths({ ORBIT_HOME: join(home, "copy") });
    mkdirSync(copy.home);
    for (const name of ["daemon.lock", "daemon.json"])
      copyFileSync(join(home, name), join(copy.home, name));
    expect(await tryConnect(copy)).toBeNull();
    writeFileSync(paths.config, "{");
    const listing = await promisify(execFile)(process.execPath, [cli, "ps", "--json"], {
      env: fixtureEnv(home),
      timeout: 10_000,
    });
    expect(JSON.parse(listing.stdout)).toEqual([]);
    const { stdout } = await promisify(execFile)(process.execPath, [cli, "daemon", "--stop"], {
      env: fixtureEnv(home),
      timeout: 10_000,
    });
    expect(stdout).toContain(`stopped daemon pid ${pids[0]}`);
    expect(existsSync(join(home, "daemon.lock"))).toBe(false);
    expect(existsSync(paths.daemonFile)).toBe(false);
    await expect.poll(() => existsSync(join(home, "stopped"))).toBe(true);
  } finally {
    const info = readDaemonInfo(paths);
    if (info) {
      process.kill(info.pid, "SIGTERM");
      await expect.poll(() => existsSync(join(home, "stopped")), { timeout: 5000 }).toBe(true);
    }
    rmSync(home, { recursive: true, force: true });
  }
}, 20000);

it("retains recent daemon diagnostics in one appendable file even if startup fails", async () => {
  const home = mkdtempSync(join(tmpdir(), "orbit-log-tail-"));
  try {
    const file = join(home, "daemon.log");
    writeFileSync(file, "earlier message\n", { mode: 0o600 });
    truncateSync(file, 9 * 1024 * 1024);
    appendFileSync(file, "\nrecent message 你好\n");
    const original = statSync(file).ino;
    writeFileSync(join(home, "sampling.json"), "{");
    const cliRun = promisify(execFile)(process.execPath, [cli, "ps"], {
      env: fixtureEnv(home),
      timeout: 10_000,
    });
    await expect(cliRun).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("sampling"),
    });
    await expect.poll(() => readFileSync(file, "utf8")).toContain("Cannot read sampling settings");
    const after = statSync(file);
    expect(after.ino).toBe(original);
    expect(after.size).toBeLessThan(1024);
    expect(readFileSync(file, "utf8")).toMatch(
      /^\[orbit\].*omitted\nrecent message 你好\norbit: Cannot read sampling/,
    );
    expect(readdirSync(home).sort()).toEqual(["daemon.log", "sampling.json"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 15_000);

it("never trims a replacement, linked log or a different output descriptor", () => {
  const home = mkdtempSync(join(tmpdir(), "orbit-log-change-"));
  const file = join(home, "daemon.log");
  const moved = join(home, "moved.log");
  const size = 9 * 1024 * 1024;
  const fd = openSync(file, "a", 0o600);
  try {
    truncateSync(file, size);
    renameSync(file, moved);
    writeFileSync(file, "different");
    truncateSync(file, size);
    trimDaemonLog(file, fd);
    expect(statSync(file).size).toBe(size);
    const alias = join(home, "alias");
    symlinkSync(moved, alias);
    trimDaemonLog(alias, fd);
    linkSync(moved, join(home, "other"));
    trimDaemonLog(moved, fd);
    expect(statSync(moved).size).toBe(size);
  } finally {
    closeSync(fd);
    rmSync(home, { recursive: true, force: true });
  }
});

it("reports the current startup hint without exposing the cause or old logs", async () => {
  const home = mkdtempSync(join(tmpdir(), "orbit-startup-hint-"));
  try {
    const file = join(home, "sampling.json");
    writeFileSync(file, '{"private-fixture-key":true}');
    writeFileSync(join(home, "daemon.log"), "orbit: stale fixture message\n");
    const result = promisify(execFile)(process.execPath, [cli, "ps"], {
      env: fixtureEnv(home),
      timeout: 6000,
    });
    await expect(result).rejects.toMatchObject({
      code: 1,
      stderr: `orbit: Cannot read sampling settings at ${file}. Check access and run orbit config sampling.\n`,
    });
    expect(readdirSync(home).sort()).toEqual(["daemon.log", "sampling.json"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 10_000);

it.each(["backup", "schema", "unreadable"])(
  "keeps CLI startup advice for a %s conflict without returning database contents",
  async (problem) => {
    const home = mkdtempSync(join(tmpdir(), "orbit-upgrade-hint-"));
    const paths = orbitPaths({ ORBIT_HOME: home });
    try {
      if (problem === "unreadable") writeFileSync(paths.db, "private fixture contents".repeat(32));
      else {
        const store = new Store(paths.db);
        store.db.exec(`DROP INDEX runs_registration; DROP INDEX runs_dispatch;
          DROP INDEX events_lifecycle; PRAGMA user_version = 18`);
        if (problem === "schema") store.db.exec("CREATE TABLE events_lifecycle(id TEXT)");
        store.close();
        if (problem === "backup") {
          mkdirSync(`${paths.db}.backups`);
          writeFileSync(join(`${paths.db}.backups`, "v18.sqlite-wal"), "private fixture contents");
        }
      }
      const result = promisify(execFile)(process.execPath, [cli, "ps", "--json"], {
        env: fixtureEnv(home),
        timeout: 10_000,
      });
      const hint =
        problem === "backup" ? "Cannot replace migration backup" : "could not open or upgrade";
      const { stderr, stdout, code } = await result.catch((error) => error);
      expect(code).toBe(1);
      expect(stdout).toBe("");
      expect(stderr).toContain(hint);
      expect(stderr).not.toMatch(/private fixture|events_lifecycle/);
      expect(existsSync(paths.daemonLock)).toBe(false);
      expect(existsSync(paths.spawnLock)).toBe(false);
      expect(existsSync(paths.daemonFile)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
  15_000,
);

it("reports an early daemon exit and releases the startup lock", async () => {
  const home = mkdtempSync(join(tmpdir(), "orbit-early-exit-"));
  const entry = join(home, "fixture.mjs");
  writeFileSync(
    entry,
    `
    import { connect } from ${JSON.stringify(new URL("../src/cli/program.ts", import.meta.url).href)};
    import { orbitPaths } from ${JSON.stringify(new URL("../src/config/paths.ts", import.meta.url).href)};
    if (process.argv[2] === "daemon") {
      console.error("private fixture output");
      process.send({ startupError: "private fixture\\ninvalid hint" }, () => process.exit(23));
    }
    await connect(orbitPaths());
  `,
  );
  try {
    const result = promisify(execFile)(process.execPath, [entry], {
      env: fixtureEnv(home),
      timeout: 6000,
    });
    await expect(result).rejects.toMatchObject({
      stderr: expect.stringMatching(/daemon.*exit.*23.*daemon\.log/),
    });
    await expect(result).rejects.toMatchObject({
      stderr: expect.not.stringContaining("private fixture"),
    });
    expect(existsSync(join(home, "daemon.spawn.lock"))).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 10_000);
