// Trajectory versions pinned by report revisions. Real store, RunService, files and HTTP handlers;
// the worker transport is an explicit double.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildReport } from "../src/bench/summary.ts";
import { OrbitClient } from "../src/client/index.ts";
import type { ClusterService } from "../src/cluster/service.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import {
  AtifTrajectory,
  BenchJob,
  Run,
  TrajectoryExportManifest,
  Trial,
} from "../src/contracts/index.ts";
import { type AppDeps, createApp } from "../src/daemon/app.ts";
import { evidenceSources } from "../src/daemon/evidence-sources.ts";
import { RunService } from "../src/runs/service.ts";
import {
  readTrajectory,
  readTrajectoryVersion,
  saveTrajectory,
  trajectoryDigest,
  trajectorySummary,
  versionPath,
} from "../src/sessions/trajectory.ts";
import { Store } from "../src/store/index.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const c of cleanups.splice(0).reverse()) c();
});
const at = "2026-12-15T00:00:00.000Z";
const atif = (message: string) =>
  AtifTrajectory.parse({
    schema_version: "ATIF-v1.7",
    extra: {
      orbit: {
        version: 1,
        importer: { name: "fixture", version: 1 },
        sources: [],
        completeness: "complete",
      },
    },
    agent: { name: "fixture", version: "1" },
    steps: [{ step_id: 1, source: "agent", message }],
  });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "orbit-evidence-pin-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = orbitPaths({ ORBIT_HOME: join(root, "home") });
  ensureHome(paths);
  const store = new Store(paths.db);
  cleanups.push(() => store.close());
  const runs = new RunService({ store, paths, probe: vi.fn() });
  const dir = (id: string) => join(runs.dirs(id).orbit, "trajectory");
  const putRun = (id: string, fields: Partial<Run> = {}) => {
    if (!fields.remote) mkdirSync(runs.dirs(id).root, { recursive: true });
    store.putRun(
      Run.parse({
        id,
        spec: { backend: "process", command: ["true"] },
        state: "succeeded",
        reason: null,
        exitCode: 0,
        node: "local",
        image: null,
        containerId: null,
        lease: null,
        code: null,
        cleanup: "done",
        note: "",
        createdAt: at,
        startedAt: at,
        endedAt: at,
        ...fields,
      }),
    );
  };
  /** Save (or rebuild) a Run's trajectory as RunService does after cleanup. */
  const save = async (id: string, message: string) => {
    const previous = await readTrajectory(dir(id));
    const saved = await saveTrajectory(
      runs.dirs(id).root,
      { trajectory: atif(message), media: [], file: join(runs.dirs(id).root, "session.jsonl") },
      previous,
      (text) => text,
    );
    const run = store.getRun(id) as Run;
    store.putRun({ ...run, trajectory: trajectorySummary(saved) });
    return trajectoryDigest(saved);
  };
  const job = BenchJob.parse({
    id: "job",
    spec: { benchmark: "b", tasks: ["t"], methods: [{ name: "m", agent: "empty" }] },
    state: "done",
    createdAt: at,
    endedAt: at,
  });
  store.putJob(job);
  const trial = Trial.parse({
    id: "job.t",
    jobId: "job",
    task: "t",
    method: "m",
    seed: 1,
    state: "done",
    solveRunId: "solve",
    verifyRunId: null,
    outcome: {
      execution: "succeeded",
      evaluation: "valid",
      score: 1,
      maxScore: 1,
      issues: [],
      cleanup: "done",
      review: null,
    },
    createdAt: at,
    endedAt: at,
  });
  store.putTrial(trial);
  const publish = (revision: number) =>
    store.addReport(buildReport(job, [trial], "finished", revision, at, (id) => store.getRun(id)));
  const app = createApp({ runs, store, paths, token: "fixture", webDir: null } as AppDeps);
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => app.request(url, init));
  const client = new OrbitClient({ url: "http://orbit.test", token: "fixture", pid: 0 });
  let n = 0;
  const exportRevision = async (reportRevision?: number) => {
    const out = join(root, `export-${++n}`);
    const result = await client.exportTrajectories({ jobs: ["job"], reportRevision, out });
    const manifest = TrajectoryExportManifest.parse(
      JSON.parse(readFileSync(result.manifest, "utf8")),
    );
    const entry = manifest.entries[0];
    const saved = AtifTrajectory.parse(
      JSON.parse(readFileSync(join(out, entry?.path ?? ""), "utf8")),
    );
    return { entry, message: saved.steps[0]?.message };
  };
  return { root, paths, store, runs, dir, putRun, save, publish, exportRevision };
}

describe("pinned trajectory versions", () => {
  it("keeps every replaced version, also for the same importer, and never substitutes another", async () => {
    const f = fixture();
    f.putRun("solve");
    const a = await f.save("solve", "first");
    const b = await f.save("solve", "second");
    const c = await f.save("solve", "third");
    expect(new Set([a, b, c]).size).toBe(3);
    const read = async (digest: string) =>
      (await readTrajectoryVersion(f.dir("solve"), digest))?.steps[0]?.message;
    expect(await read(a)).toBe("first");
    expect(await read(b)).toBe("second");
    expect(await read(c)).toBe("third");
    expect(readdirSync(join(f.dir("solve"), "versions")).sort()).toEqual(
      [versionPath(a), versionPath(b)].map((p) => p.slice("versions/".length)).sort(),
    );
    for (const file of ["trajectory.json", versionPath(a), versionPath(b)])
      expect(statSync(join(f.dir("solve"), file)).nlink).toBe(1);
    // Saving identical contents keeps no duplicate; a lost version reads as gone, not as current.
    await f.save("solve", "third");
    expect(readdirSync(join(f.dir("solve"), "versions"))).toHaveLength(2);
    rmSync(join(f.dir("solve"), versionPath(b)));
    expect(await read(b)).toBeUndefined();
  });

  it("exports the trajectory each report revision pinned after a rebuild", async () => {
    const f = fixture();
    f.putRun("solve");
    const first = await f.save("solve", "first");
    f.publish(1);
    expect(f.store.reports("job")[0]?.methods[0]?.entries[0]?.trajectory).toBe(first);
    const second = await f.save("solve", "rebuilt");
    f.publish(2);
    expect(await f.exportRevision(1)).toMatchObject({
      message: "first",
      entry: { digest: first, pinned: true },
    });
    expect(await f.exportRevision(2)).toMatchObject({
      message: "rebuilt",
      entry: { digest: second, pinned: true },
    });
    expect(await f.exportRevision()).toMatchObject({
      message: "rebuilt",
      entry: { digest: second, pinned: false },
    });
    rmSync(join(f.dir("solve"), versionPath(first)));
    await expect(f.exportRevision(1)).rejects.toThrow(/no longer has the trajectory version/);
  });

  it("records a missing trajectory at publication and leaves older Runs unpinned", async () => {
    const f = fixture();
    f.putRun("solve");
    f.publish(1);
    expect(f.store.reports("job")[0]?.methods[0]?.entries[0]?.trajectory).toBeNull();
    await expect(f.exportRevision(1)).rejects.toThrow(/had no Agent trajectory when the report/);
    // A summary saved before digests: the revision cannot pin it and reads the current document.
    await f.save("solve", "legacy");
    const run = f.store.getRun("solve") as Run;
    const { digest: _digest, ...legacy } = run.trajectory as NonNullable<Run["trajectory"]>;
    f.store.putRun({ ...run, trajectory: legacy });
    f.publish(2);
    expect(f.store.reports("job")[1]?.methods[0]?.entries[0]).not.toHaveProperty("trajectory");
    expect(await f.exportRevision(2)).toMatchObject({
      message: "legacy",
      entry: { pinned: false },
    });
    // Reading the cached trajectory fills the missing digest for later revisions.
    await f.runs.trajectory("solve");
    expect(f.store.getRun("solve")?.trajectory?.digest).toMatch(/^sha256:/);
  });

  it("reads a worker Run's pinned version through the trajectory file API", async () => {
    const f = fixture();
    f.putRun("remote", { remote: true });
    const kept = atif("kept");
    const current = atif("current");
    const versions = new Map<string, Response | (() => Response)>();
    const cluster = {
      trajectory: vi.fn(async () => current),
      trajectoryFile: vi.fn(async (_run: Run, rel: string) => {
        const hit = versions.get(rel);
        return typeof hit === "function"
          ? hit()
          : (hit ?? new Response("not found", { status: 404 }));
      }),
    } as unknown as ClusterService;
    const sources = evidenceSources({ runs: f.runs, cluster });
    const run = f.store.getRun("remote") as Run;
    versions.set(versionPath(trajectoryDigest(kept)), () => new Response(JSON.stringify(kept)));
    expect((await sources.trajectory(run, trajectoryDigest(kept)))?.steps[0]?.message).toBe("kept");
    // Never replaced: the current document is still the pinned one.
    expect((await sources.trajectory(run, trajectoryDigest(current)))?.steps[0]?.message).toBe(
      "current",
    );
    // Replaced and its version gone, or a version file whose contents differ: unavailable.
    expect(await sources.trajectory(run, trajectoryDigest(atif("gone")))).toBeNull();
    const forged = trajectoryDigest(atif("forged"));
    versions.set(versionPath(forged), () => new Response(JSON.stringify(kept)));
    expect(await sources.trajectory(run, forged)).toBeNull();
    expect(existsSync(f.dir("remote"))).toBe(false);
  });
});
