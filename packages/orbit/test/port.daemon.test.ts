import { existsSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect, stopDaemon } from "../src/cli/daemon.ts";
import { tryConnect } from "../src/client/index.ts";
import { readDaemonInfo } from "../src/config/daemon-info.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { acquireProcessLock } from "../src/lib/lock.ts";

const dir = mkdtempSync(join(tmpdir(), "orbit-port-"));
const probe = async () => ({
  node: "t",
  probedAt: new Date().toISOString(),
  gpus: [],
  gpuError: null,
  devices: [],
  cpu: { count: 4, load1: 0, busy: 0 },
  memory: { totalGB: 16, availableGB: 16 },
  disk: { path: dir, totalGB: 100, freeGB: 100 },
});

/** Another user's daemon holding a port. */
let busy: Server;
let port = 0;
beforeAll(async () => {
  busy = createServer();
  await new Promise<void>((r) => busy.listen(0, "127.0.0.1", r));
  port = (busy.address() as { port: number }).port;
});
afterAll(() => {
  busy.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("daemon port", () => {
  it("leaves the home absent on an invalid foreground data path", async () => {
    const home = join(dir, "invalid");
    const paths = orbitPaths({ ORBIT_HOME: home, ORBIT_DATA: join(home, "orbit.db") });
    await expect(startDaemon(paths, { port: 0, probe })).rejects.toThrow(/reserved/);
    expect(existsSync(home)).toBe(false);
  });

  it("refuses to claim a shutdown during spawn or to replace a live daemon with a missing lock", async () => {
    const paths = orbitPaths({ ORBIT_HOME: mkdtempSync(join(dir, "guard-")) });
    const release = acquireProcessLock(paths.spawnLock);
    try {
      await expect(stopDaemon(paths)).rejects.toThrow(/startup is in progress/);
    } finally {
      release();
    }
    const daemon = await startDaemon(paths, { port: 0, probe });
    const moved = join(paths.home, "moved-lock");
    renameSync(paths.daemonLock, moved);
    try {
      await expect(stopDaemon(paths)).rejects.toThrow(/without its lock/);
      await expect(connect(paths)).rejects.toThrow(/without its lock/);
      await expect(startDaemon(paths, { port: 0, probe })).rejects.toThrow(/without its lock/);
      expect(existsSync(paths.daemonLock)).toBe(false);
    } finally {
      renameSync(moved, paths.daemonLock);
      await daemon.stop();
    }
  });
  it("only reads bounded local endpoints and checks the live owner before connecting", async () => {
    const home = mkdtempSync(join(dir, "discovery-"));
    const paths = orbitPaths({ ORBIT_HOME: home });
    const info = { url: `http://127.0.0.1:${port}`, pid: process.pid, token: "fixture" };
    writeFileSync(paths.daemonFile, JSON.stringify(info));
    expect(readDaemonInfo(paths)).toEqual(info);
    expect(await tryConnect(paths)).toBeNull();
    for (const invalid of [
      { pid: 0 },
      { pid: -14 },
      { url: "https://example.invalid" },
      { url: "http://127.0.0.1:65536" },
      { url: "http://127.0.0.1:80/path" },
      { token: "" },
      { token: "a".repeat(65536) },
    ]) {
      writeFileSync(paths.daemonFile, JSON.stringify({ ...info, ...invalid }));
      expect(readDaemonInfo(paths)).toBeNull();
    }
    const link = orbitPaths({ ORBIT_HOME: mkdtempSync(join(dir, "discovery-link-")) });
    writeFileSync(paths.daemonFile, JSON.stringify(info));
    symlinkSync(paths.daemonFile, link.daemonFile);
    expect(readDaemonInfo(link)).toBeNull();
  });

  it("takes a free port when the default one is busy, and clients still find it", async () => {
    const paths = { ...orbitPaths({ ORBIT_HOME: join(dir, "a") }), port };
    const d = await startDaemon(paths, { probe });
    try {
      expect(new URL(d.url).port).not.toBe(String(port));
      expect(await tryConnect(paths)).not.toBeNull();
    } finally {
      await d.stop();
    }
  });

  it("fails when ORBIT_PORT asked for the busy port", async () => {
    const paths = orbitPaths({ ORBIT_HOME: join(dir, "b"), ORBIT_PORT: String(port) });
    await expect(startDaemon(paths, { probe })).rejects.toThrow(/EADDRINUSE/);
    expect(existsSync(join(paths.home, "daemon.lock"))).toBe(false);
    const d = await startDaemon(paths, { port: 0, probe });
    await d.stop();
  });

  it("refuses a second daemon on the same home before port fallback and releases on stop", async () => {
    const paths = orbitPaths({ ORBIT_HOME: join(dir, "single") });
    const d = await startDaemon(paths, { port: 0, probe });
    try {
      const other = orbitPaths({ ORBIT_HOME: paths.home, ORBIT_DATA: join(dir, "other") });
      await expect(
        startDaemon({ ...other, port: Number(new URL(d.url).port) }, { probe }),
      ).rejects.toThrow(`running process PID ${process.pid}`);
      expect(existsSync(other.data)).toBe(false);
      expect((await tryConnect(paths))?.info.url).toBe(d.url);
    } finally {
      await d.stop();
    }
    expect(existsSync(join(paths.home, "daemon.lock"))).toBe(false);
    const restarted = await startDaemon(paths, { port: 0, probe });
    await Promise.all([restarted.stop(), restarted.stop()]);
    await restarted.stop();
  });
});
