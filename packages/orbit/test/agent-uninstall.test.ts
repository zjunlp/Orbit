// Real temporary release trees and SQLite, with no daemon or execution started.
import {
  existsSync,
  linkSync,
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
import { orbitPaths } from "../src/config/paths.ts";
import { Lease, Run } from "../src/contracts/index.ts";
import { AgentVersionService } from "../src/daemon/agent-versions.ts";
import { AgentRegistry } from "../src/harness/registry.ts";
import { installedVersions, MANIFEST } from "../src/harness/versions.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";

const agent = "codex";
const version = "1.2.3";
const close: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const finish of close.splice(0)) await finish();
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "orbit-release-"));
  const paths = orbitPaths({ ORBIT_HOME: home });
  const root = paths.agentVersions;
  const parent = join(root, agent);
  const dir = join(parent, version);
  const file = join(dir, MANIFEST);
  const saved = join(home, "saved");
  const record = {
    version,
    path: dir,
    package: "@openai/codex",
    cliVersion: `codex-cli ${version}`,
    installedAt: "2026-01-01T00:00:00.000Z",
  };
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
  const store = new Store(":memory:");
  const agents = new AgentRegistry(paths.agents, { PATH: "" }, root);
  const runs = new RunService({ store, paths, agents, probe: vi.fn() });
  const service = new AgentVersionService({ runs, agents, paths, self: ["fixture"] });
  close.push(async () => {
    await runs.stop();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const run = Run.parse({
    id: "original",
    spec: { image: "fixture", command: ["true"], auth: "fixture", agentOptions: { version } },
    state: "queued",
    reason: null,
    exitCode: null,
    node: paths.node,
    image: "fixture",
    containerId: null,
    lease: null,
    code: null,
    cleanup: "pending",
    note: "",
    createdAt: record.installedAt,
    startedAt: null,
    endedAt: null,
  });
  const submit = vi.spyOn(runs, "submit").mockResolvedValue(run);
  return { root, parent, dir, file, saved, record, store, runs, service, run, submit };
}

it.each(["root", "parent", "dir", "file", "hardlink"] as const)(
  "refuses a link at %s without modifying its target",
  (kind) => {
    const f = fixture();
    if (kind === "hardlink") linkSync(f.file, f.saved);
    else {
      renameSync(f[kind], f.saved);
      symlinkSync(f.saved, f[kind]);
    }
    expect(installedVersions(f.root, agent)).toEqual([]);
    expect(() => f.service.uninstall(agent, version)).toThrow("not installed");
    expect(JSON.parse(readFileSync(f.file, "utf8"))).toEqual(f.record);
  },
);

it.each(["path", "package", "version", "cliVersion"])(
  "preserves a release with a foreign %s",
  (key) => {
    const f = fixture();
    writeFileSync(f.file, JSON.stringify({ ...f.record, [key]: "other" }));
    expect(() => f.service.uninstall(agent, version)).toThrow("not installed");
    expect(existsSync(f.file)).toBe(true);
  },
);

it("checks the directory again after checking for active users", () => {
  const f = fixture();
  vi.spyOn(f.runs, "agentVersionBlocker").mockImplementationOnce(() => {
    renameSync(f.dir, f.saved);
    mkdirSync(f.dir);
    writeFileSync(f.file, JSON.stringify(f.record));
    return undefined;
  });
  expect(() => f.service.uninstall(agent, version)).toThrow("changed during uninstall");
  expect(existsSync(f.file)).toBe(true);
});

it("finds older queued installations without loading the latest page of history", () => {
  const { store, service, run, submit } = fixture();
  const spec = {
    ...run.spec,
    group: "agent-install",
    tags: { agent, agentVersion: version },
    auth: undefined,
    agentOptions: undefined,
  };
  store.tx(() => {
    store.putRun({ ...run, spec });
    for (let i = 0; i < 1001; i++)
      store.putRun({
        ...run,
        id: `newer-${i}`,
        createdAt: "2026-12-01T00:00:00.000Z",
        spec,
        state: "succeeded",
        cleanup: "done",
      });
  });
  const list = vi.spyOn(store, "listRuns");
  expect(() => service.install(agent, { version })).toThrow(`orbit show ${run.id}`);
  expect(() => service.uninstall(agent, version)).toThrow("Run original");
  store.db.exec("UPDATE runs SET grp = NULL WHERE id = 'original'");
  expect(() => service.install(agent, { version })).toThrow("already being installed");
  expect(submit).not.toHaveBeenCalled();
  expect(list).not.toHaveBeenCalled();
});

it("protects a pinned release from the queue until cleanup releases its lease", () => {
  const { store, service, run, file } = fixture();
  store.putRun(run);
  expect(() => service.uninstall(agent, version)).toThrow("Run original");
  const lease = Lease.parse({
    id: "lease",
    runId: run.id,
    node: run.node,
    gpuIds: [],
    cpus: 1,
    memGB: 1,
    state: "active",
    createdAt: run.createdAt,
    releasedAt: null,
  });
  store.putRun({ ...run, state: "failed", cleanup: "failed", lease });
  store.putLease(lease);
  expect(() => service.uninstall(agent, version)).toThrow("Run original");
  expect(existsSync(file)).toBe(true);
  const released = { ...lease, state: "released" as const, releasedAt: run.createdAt };
  store.putLease(released);
  store.putRun({ ...run, state: "failed", cleanup: "done", lease: released });
  service.uninstall(agent, version);
  expect(existsSync(file)).toBe(false);
});
