// Real files, SQLite and loopback HTTP/CLI; synthetic Run records with execution stopped.
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ServerType, serve } from "@hono/node-server";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { BenchmarkRegistry } from "../src/bench/registry.ts";
import { BenchService } from "../src/bench/service.ts";
import { registerWarm } from "../src/cli/warm.ts";
import { OrbitClient } from "../src/client/index.ts";
import { ensureHome, orbitPaths, runDirs } from "../src/config/paths.ts";
import { Run, type WarmStep } from "../src/contracts/index.ts";
import { type AppDeps, createApp } from "../src/daemon/app.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";

const token = "warm-log-http-fixture";
const secretName = "ORBIT_WARM_LOG_FIXTURE_SECRET";
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
async function fixture(text: string, state: WarmStep["state"] = "failed", secret?: string) {
  const root = mkdtempSync(join(tmpdir(), "orbit-warm-log-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = orbitPaths({ ORBIT_HOME: join(root, "home") });
  ensureHome(paths);
  const store = new Store(paths.db);
  cleanups.push(() => store.close());
  const now = new Date().toISOString();
  if (secret) vi.stubEnv(secretName, secret);
  const run = Run.parse({
    id: "warm-log-fixture",
    spec: {
      command: ["synthetic-not-executed"],
      image: "fixture",
      warm: {},
      timeoutMin: 10,
      passEnv: secret ? [secretName] : [],
    },
    state: "running",
    reason: null,
    exitCode: null,
    node: paths.node,
    image: "fixture",
    containerId: "synthetic-not-created",
    lease: null,
    code: null,
    cleanup: "pending",
    note: "",
    createdAt: now,
    startedAt: now,
    endedAt: null,
    warm: {
      startupMs: 1,
      readyAt: now,
      closing: false,
      steps: [
        {
          requestId: "initial",
          command: ["synthetic-not-executed"],
          index: 0,
          state,
          submittedAt: now,
          startedAt: now,
          endedAt: ["succeeded", "failed", "cancelled"].includes(state) ? now : null,
          exitCode: state === "failed" ? 7 : null,
          reason: null,
          output: "warm/0000",
        },
      ],
    },
  });
  store.putRun(run);
  const file = join(runDirs(paths, run.id).output, "warm/0000/log.txt");
  mkdirSync(join(runDirs(paths, run.id).output, "warm/0000"), { recursive: true });
  writeFileSync(file, text);
  const runs = new RunService({ store, paths, probe: vi.fn() });
  await runs.stop();
  const registry = new BenchmarkRegistry(paths.benchmarks);
  const bench = new BenchService({ store, paths, runs, registry });
  bench.stop();
  const app = createApp({
    token,
    paths,
    runs,
    bench,
    store,
    benchmarks: registry,
    webDir: null,
  } as AppDeps);
  const server = await new Promise<ServerType>((resolve) => {
    const listener = serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch }, () =>
      resolve(listener),
    );
  });
  cleanups.push(async () => {
    bench.stop();
    await runs.stop();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      if ("closeAllConnections" in server) server.closeAllConnections();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture listener missing");
  const url = `http://127.0.0.1:${address.port}`;
  const client = new OrbitClient({ url, token, pid: process.pid });
  const endpoint = `${url}/api/v1/runs/${run.id}/warm/steps/initial/log`;
  return { root, file, store, run, client, endpoint, runs };
}

it("keeps the default head and exposes a failed idle step's tail with original byte positions", async () => {
  const text = `${"progress\n".repeat(10_000)}FINAL_FAILURE: fixture exit 7\n`;
  const f = await fixture(text);
  const head = await f.client.warmLog(f.run.id, "initial");
  expect(head).toMatchObject({
    offset: 0,
    next: 65536,
    size: Buffer.byteLength(text),
    eof: false,
    truncated: true,
  });
  expect(head.text).toBe(text.slice(0, 65536));
  expect(head.text).not.toContain("FINAL_FAILURE");
  const tail = await f.client.warmLog(f.run.id, "initial", { offset: -1024, limit: 1024 });
  expect(tail.text).toContain("FINAL_FAILURE: fixture exit 7");
  expect(tail).toMatchObject({ next: Buffer.byteLength(text), eof: true, truncated: true });
  expect(tail.offset).toBeGreaterThan(0);
  expect(f.store.getRun(f.run.id)?.state).toBe("running");
  expect(f.store.listRuns({ limit: -1 })).toHaveLength(1);
});

it("pages UTF-8 and cross-window synthetic secrets without gaps, duplicates or exposed suffixes", async () => {
  const secret = "fixture-secret-边界-12345";
  const text = `${"p".repeat(250)}${secret}\n${"中文🙂 progress\n".repeat(90)}END\n`;
  const f = await fixture(text, "succeeded", secret);
  let offset = 0;
  let combined = "";
  for (let index = 0; index < 30; index++) {
    const chunk = await f.client.warmLog(f.run.id, "initial", { offset, limit: 257 });
    expect(chunk.offset).toBe(offset);
    expect(chunk.text).not.toContain("�");
    expect(chunk.next).toBeGreaterThan(offset);
    combined += chunk.text;
    offset = chunk.next;
    if (chunk.eof) break;
  }
  expect(offset).toBe(Buffer.byteLength(text));
  expect(combined).toBe(text.replaceAll(secret, "[redacted]"));
  const inside = await f.client.warmLog(f.run.id, "initial", { offset: 258, limit: 100 });
  expect(inside.text).not.toContain("边界");
  expect(inside.text).not.toContain("12345");
});

it("withholds an active log's secret suffix and flushes it when the step ends while Run stays active", async () => {
  const secret = "fixture-secret-completion";
  const prefix = "public line\n".repeat(8);
  const f = await fixture(prefix + secret.slice(0, 7), "running", secret);
  const first = await f.client.warmLog(f.run.id, "initial");
  expect(first.eof).toBe(false);
  const waiting = await f.client.warmLog(f.run.id, "initial", { offset: first.next });
  expect(waiting).toMatchObject({ text: "", next: first.next, eof: false, truncated: true });
  appendFileSync(f.file, `${secret.slice(7)}\nFINISHED\n`);
  const second = await f.client.warmLog(f.run.id, "initial", { offset: first.next });
  const step = f.run.warm?.steps[0];
  if (!step) throw new Error("fixture step missing");
  step.state = "succeeded";
  step.endedAt = new Date().toISOString();
  f.store.putRun(f.run);
  const last = await f.client.warmLog(f.run.id, "initial", { offset: second.next });
  expect(first.text + second.text + last.text).toBe(`${prefix}[redacted]\nFINISHED\n`);
  expect(last.eof).toBe(true);
  expect(f.store.getRun(f.run.id)?.state).toBe("running");
});

it("treats a lost step conservatively until its environment is terminal", async () => {
  const secret = "fixture-secret-uncertain";
  const text = `plain\n${secret}`;
  const f = await fixture(text, "lost", secret);
  const active = await f.client.warmLog(f.run.id, "initial");
  expect(active.eof).toBe(false);
  expect(active.next).toBeLessThan(Buffer.byteLength(text));
  for (const cleanup of ["pending", "failed"] as const) {
    f.store.putRun({ ...f.run, state: "lost", cleanup, endedAt: new Date().toISOString() });
    expect(await f.client.warmLog(f.run.id, "initial", { offset: active.next })).toMatchObject({
      eof: false,
      text: "",
      next: active.next,
    });
  }
  f.store.putRun({ ...f.run, state: "lost", cleanup: "done", endedAt: new Date().toISOString() });
  const ended = await f.client.warmLog(f.run.id, "initial", { offset: active.next });
  expect(ended.eof).toBe(true);
  expect(active.text + ended.text).toBe("plain\n[redacted]");
});

it("requires authentication, bounds numeric queries and distinguishes missing steps", async () => {
  const f = await fixture("fixture\n");
  expect((await fetch(f.endpoint)).status).toBe(401);
  for (const query of [
    "limit=0",
    "limit=-1",
    "limit=1048577",
    "limit=1.5",
    "offset=NaN",
    "offset=Infinity",
    "offset=0.5",
  ]) {
    const response = await fetch(`${f.endpoint}?${query}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status, query).toBe(400);
  }
  await expect(f.client.warmLog(f.run.id, "missing")).rejects.toThrow(/not found/);
  const beyond = await f.client.warmLog(f.run.id, "initial", { offset: 999 });
  expect(beyond).toMatchObject({
    offset: 8,
    next: 8,
    size: 8,
    text: "",
    eof: true,
    truncated: true,
  });
});

it.each(["file", "parent"])(
  "does not read an outside %s symlink and closes descriptors",
  async (kind) => {
    const f = await fixture("public fixture\n");
    const outside = join(f.root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "log.txt"), "PRIVATE_SYNTHETIC_FILE");
    const target = kind === "file" ? f.file : join(f.file, "..");
    rmSync(target, { recursive: true, force: true });
    symlinkSync(kind === "file" ? join(outside, "log.txt") : outside, target);
    const result = await f.client.warmLog(f.run.id, "initial", { offset: -128, limit: 128 });
    expect(result.text).toBe("");
    expect(result.size).toBe(0);
    const openFiles = readdirSync("/proc/self/fd").flatMap((fd) => {
      try {
        return [readlinkSync(`/proc/self/fd/${fd}`)];
      } catch {
        return [];
      }
    });
    expect(openFiles).not.toContain(join(outside, "log.txt"));
  },
);

it("returns empty metadata for an unwritten step and preserves tail/offset CLI semantics", async () => {
  const f = await fixture("first\nsecond\nFINAL\n");
  const invoke = async (args: string[]) => {
    let output: unknown;
    const cli = new Command();
    cli.exitOverride();
    registerWarm(
      cli,
      async () => f.client,
      (json, value, format) => {
        output = json ? value : format();
      },
    );
    await cli.parseAsync(["warm", "logs", f.run.id, ...args], { from: "user" });
    return output;
  };
  expect(await invoke(["--tail", "6", "--limit", "6", "--json"])).toMatchObject({
    text: "FINAL\n",
    eof: true,
    truncated: true,
  });
  expect(await invoke(["--offset", "6", "--limit", "7", "--json"])).toMatchObject({
    offset: 6,
    next: 13,
    text: "second\n",
  });
  expect(await invoke(["--tail", "6", "--limit", "6"])).toContain("FINAL");
  await expect(invoke(["--tail", "6", "--offset", "0"])).rejects.toThrow();
  await expect(invoke(["--limit", "0"])).rejects.toThrow();
  rmSync(f.file);
  expect(await f.client.warmLog(f.run.id, "initial")).toMatchObject({
    text: "",
    offset: 0,
    next: 0,
    size: 0,
    eof: true,
    truncated: false,
  });
});
