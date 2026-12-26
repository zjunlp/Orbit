// Real SQLite, credentials, registry parsing and log filtering. Execution and removal are doubles.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AuthStore } from "../src/auth/index.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import { Run } from "../src/contracts/index.ts";
import { DOCKER_RETRY_MS } from "../src/executor/control.ts";
import * as docker from "../src/executor/docker.ts";
import * as processBackend from "../src/executor/process/backend.ts";
import { AgentRegistry } from "../src/harness/registry.ts";
import { RegistryError } from "../src/lib/private-json.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";

vi.mock("../src/executor/process/backend.ts", async (original) => ({
  ...(await original<typeof processBackend>()),
  cleanupProcess: vi.fn(async () => true),
}));
vi.mock("../src/executor/docker.ts", async (original) => ({
  ...(await original<typeof docker>()),
  inspectContainer: vi.fn(),
  waitContainer: vi.fn(() => new Promise(() => {})),
  followLogs: vi.fn(() => ({ stop: vi.fn(), done: Promise.resolve(true) })),
  stopContainer: vi.fn(async () => true),
  removeContainer: vi.fn(async () => true),
}));
vi.mock("../src/executor/sampling.ts", () => ({
  startUsage: () => () => {},
  stopUsage: async () => {},
}));

const marker = "synthetic-profile-value";
const login = (date: string) =>
  JSON.stringify({ tokens: { access_token: marker }, last_refresh: date });
const fixtures: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of fixtures.splice(0)) await close();
  vi.useRealTimers();
  vi.clearAllMocks();
});

function fixture(state: "queued" | "starting" | "running", authenticated: boolean, docker = false) {
  const home = mkdtempSync(join(tmpdir(), "orbit-registry-recovery-"));
  const paths = orbitPaths({ ORBIT_HOME: home });
  ensureHome(paths);
  const store = new Store(paths.db);
  const auth = new AuthStore(paths.auth);
  const agents = new AgentRegistry(paths.agents);
  const profile = { name: "fixture", harness: "codex", kind: "login" as const };
  auth.put({ ...profile, secret: login("2026-01-01") });
  const original = readFileSync(paths.auth);
  const runs = new RunService({
    store,
    paths,
    agents,
    auth,
    probe: vi.fn(),
    reconcileMs: 0,
    tickMs: 50,
  });
  fixtures.push(async () => {
    await runs.stop();
    if (store.db.isOpen) store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const id = "fixture";
  const dirs = runs.dirs(id);
  mkdirSync(join(dirs.agent, "codex"), { recursive: true });
  const credential = join(dirs.agent, "codex", "auth.json");
  if (authenticated) writeFileSync(credential, login("2026-03-01"));
  writeFileSync(dirs.log, `prefix ${marker} suffix`);
  const at = new Date().toISOString();
  const run = Run.parse({
    id,
    spec: {
      ...(docker ? { image: "fixture" } : { backend: "process" }),
      ...(authenticated && { auth: profile.name }),
      command: ["true"],
    },
    state,
    reason: null,
    exitCode: null,
    node: paths.node,
    image: null,
    containerId: docker ? "container" : null,
    lease:
      state === "queued"
        ? null
        : {
            id: "lease",
            runId: id,
            node: paths.node,
            gpuIds: [],
            cpus: 1,
            memGB: 1,
            state: "active",
            createdAt: at,
            releasedAt: null,
          },
    code: null,
    cleanup: "pending",
    note: "",
    createdAt: at,
    startedAt: state === "running" ? at : null,
    endedAt: null,
  });
  store.putRun(run);
  if (run.lease) store.putLease(run.lease);
  return { paths, store, auth, original, runs, id, dirs, credential, profile };
}

it("cancels queued work without resolving credentials from an unreadable registry", async () => {
  const { paths, runs, id } = fixture("queued", false);
  writeFileSync(paths.auth, `{broken ${marker}`);
  expect(await runs.cancel(id)).toMatchObject({ state: "cancelled", cleanup: "done" });
  expect(JSON.stringify(runs.get(id))).not.toContain(marker);
});

it.each([false, true])(
  "refreshes only the original login (profile replaced: %s)",
  async (replaced) => {
    const { runs, store, id, auth, profile } = fixture("running", true);
    const record = store.getRun(id);
    if (!record) throw new Error("missing fixture");
    if (replaced) {
      store.putRun({ ...record, startedAt: "2025-01-01T00:00:00.000Z" });
      auth.put({ ...profile, secret: login("2026-02-01") });
    }
    await runs.start();
    expect(runs.get(id)?.cleanup).toBe("done");
    expect(auth.get(profile.name)?.secret).toBe(login(replaced ? "2026-02-01" : "2026-03-01"));
    expect(store.eventsPage(id, { kind: "auth", limit: 2 })).toHaveLength(replaced ? 0 : 1);
  },
);

it.each(["auth", "agents"] as const)(
  "retains the outcome and lease while %s.json is damaged and retries after repair",
  async (broken) => {
    const { paths, store, auth, original, runs, id, dirs, credential, profile } = fixture(
      "starting",
      true,
    );
    writeFileSync(paths[broken], `{broken ${marker}`);
    await runs.start();
    expect(runs.get(id)).toMatchObject({ state: "lost", cleanup: "failed" });
    expect(store.activeLeases()).toHaveLength(1);
    expect(existsSync(credential)).toBe(false);
    expect(JSON.stringify(store.eventsPage(id, { limit: 50 }))).not.toContain(marker);
    if (broken === "auth") {
      expect(() => runs.redactor(runs.get(id) ?? undefined)).toThrow(RegistryError);
      expect(readFileSync(dirs.log, "utf8")).toContain(marker);
      writeFileSync(paths.auth, original);
    } else {
      expect(readFileSync(dirs.log, "utf8")).not.toContain(marker);
      writeFileSync(paths.agents, '{"version":1,"agents":[]}');
    }
    auth.put({ ...profile, secret: login("2026-02-01") });
    writeFileSync(credential, login("2026-03-01"));
    await vi.waitFor(() => expect(runs.get(id)?.cleanup).toBe("done"));
    expect(auth.get(profile.name)?.secret).toBe(login("2026-02-01"));
    expect(existsSync(credential)).toBe(false);
    expect(readFileSync(dirs.log, "utf8")).toBe("prefix [redacted] suffix");
    expect(store.activeLeases()).toEqual([]);
    expect(store.eventsPage(id, { kind: "lost", limit: 2 })).toHaveLength(1);
  },
);

it("recovers a failed redaction across a closed database and does not release on removal failure", async () => {
  const { paths, runs, store, id, original, dirs } = fixture("starting", false);
  writeFileSync(paths.auth, "{");
  await runs.start();
  await runs.stop();
  expect(store.getRun(id)).toMatchObject({ state: "lost", cleanup: "failed" });
  store.close();
  writeFileSync(paths.auth, original);
  const reopened = new Store(paths.db);
  const recovered = new RunService({
    paths,
    store: reopened,
    auth: new AuthStore(paths.auth),
    probe: vi.fn(),
    reconcileMs: 0,
    tickMs: 50,
  });
  const retry = Promise.withResolvers<boolean>();
  const remove = vi
    .mocked(processBackend.cleanupProcess)
    .mockClear()
    .mockResolvedValueOnce(false)
    .mockReturnValueOnce(retry.promise);
  try {
    await recovered.start();
    await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(2));
    expect(reopened.activeLeases()).toHaveLength(1);
    retry.resolve(true);
    await vi.waitFor(() => expect(recovered.get(id)?.cleanup).toBe("done"));
    expect(readFileSync(dirs.log, "utf8")).toBe("prefix [redacted] suffix");
    expect(reopened.activeLeases()).toEqual([]);
    expect(reopened.eventsPage(id, { kind: "lost", limit: 2 })).toHaveLength(1);
  } finally {
    retry.resolve(true);
    await recovered.stop();
    reopened.close();
  }
});

it("does not remove files through a replacement Agent directory", async () => {
  const { paths, runs, id, dirs, credential } = fixture("starting", true);
  const external = join(paths.home, "unrelated");
  renameSync(join(dirs.agent, "codex"), external);
  symlinkSync(external, join(dirs.agent, "codex"));
  writeFileSync(paths.agents, "{");
  await runs.start();
  expect(runs.get(id)).toMatchObject({ state: "lost", cleanup: "failed" });
  expect(readFileSync(credential, "utf8")).toBe(login("2026-03-01"));
});

it("refuses a missing active profile and never redacts a redirected source", async () => {
  const { paths, runs, id, original, dirs, auth, profile } = fixture("running", true);
  auth.remove(profile.name);
  await runs.start();
  expect(runs.get(id)).toMatchObject({ state: "lost", cleanup: "failed" });
  expect(() => runs.redactor(runs.get(id) ?? undefined)).toThrow(RegistryError);
  const originalLog = join(dirs.root, "original-log");
  renameSync(dirs.log, originalLog);
  symlinkSync(originalLog, dirs.log);
  writeFileSync(paths.auth, original);
  await runs.tick();
  await runs.stop();
  expect(runs.get(id)?.cleanup).toBe("failed");
  expect(readFileSync(originalLog, "utf8")).toContain(marker);
});

it("waits for the interrupted log writer before returning from shutdown", async () => {
  const { runs } = fixture("running", false, true);
  const writer = Promise.withResolvers<boolean>();
  const stop = vi.fn();
  vi.mocked(docker.followLogs).mockReturnValueOnce({ stop, done: writer.promise });
  vi.mocked(docker.inspectContainer).mockResolvedValue({
    id: "container",
    startedAt: new Date().toISOString(),
    running: true,
    exitCode: 0,
    oomKilled: false,
    health: null,
    gpuIds: [],
    pid: 0,
  });
  await runs.start();
  const finished = vi.fn();
  const closing = runs.stop().then(finished);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(stop).toHaveBeenCalledOnce();
  expect(finished).not.toHaveBeenCalled();
  writer.resolve(false);
  await closing;
  expect(finished).toHaveBeenCalledOnce();
});

it("retains the previous log until Docker recovery can safely replay it", async () => {
  const { paths, runs, id, original, dirs } = fixture("running", true, true);
  writeFileSync(paths.auth, "{");
  writeFileSync(dirs.log, "existing filtered log");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.mocked(docker.inspectContainer).mockResolvedValue({
    id: "container",
    startedAt: new Date().toISOString(),
    running: true,
    exitCode: 0,
    oomKilled: false,
    health: null,
    gpuIds: [],
    pid: 0,
  });
  await runs.start();
  expect(readFileSync(dirs.log, "utf8")).toBe("existing filtered log");
  expect(docker.followLogs).not.toHaveBeenCalled();
  await runs.cancel(id);
  expect(docker.stopContainer).toHaveBeenCalledWith("container");
  writeFileSync(paths.auth, original);
  await vi.advanceTimersByTimeAsync(DOCKER_RETRY_MS);
  expect(docker.followLogs).toHaveBeenCalledOnce();
  expect(vi.mocked(docker.followLogs).mock.calls[0]?.[2]?.apply(marker)).toBe("[redacted]");
});
