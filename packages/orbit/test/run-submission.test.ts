// Real loopback HTTP, SQLite and Git snapshots. Admission is an explicit fixture and execution stays stopped.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type ServerType, serve } from "@hono/node-server";
import { afterEach, expect, it, vi } from "vitest";
import { BenchmarkRegistry } from "../src/bench/library/registry.ts";
import { BenchService } from "../src/bench/service.ts";
import { createProgram } from "../src/cli/program.ts";
import { OrbitClient, RunSubmissionProtocolError } from "../src/client/index.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import { type DoctorCheck, Run, RunSpec, type RunSpecInput } from "../src/contracts/index.ts";
import { type AppDeps, createApp } from "../src/daemon/app.ts";
import * as ids from "../src/lib/ids.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";

const cleanup: (() => void | Promise<void>)[] = [];
const exitCode = process.exitCode;
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
  process.exitCode = exitCode;
});
const spec: RunSpecInput = {
  image: "synthetic/not-executed",
  command: ["true"],
  resources: { cpus: 1, memGB: 1, gpus: 0 },
};
const request = (input: RunSpecInput = spec) => ({ requestId: randomUUID(), spec: input });
const token = "submission-fixture-token";
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "orbit-run-submission-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = orbitPaths({ ORBIT_HOME: join(root, "home") });
  ensureHome(paths);
  async function boot() {
    const store = new Store(paths.db);
    const runs = new RunService({ paths, store, probe: vi.fn() });
    await runs.stop();
    const admission = vi
      .spyOn(runs as unknown as { preflight(spec: RunSpec): Promise<DoctorCheck[]> }, "preflight")
      .mockResolvedValue([]);
    const registry = new BenchmarkRegistry(paths.benchmarks);
    const bench = new BenchService({ store, paths, runs, registry });
    bench.stop();
    const app = createApp({
      token,
      startedAt: new Date().toISOString(),
      runs,
      store,
      paths,
      bench,
      benchmarks: registry,
      webDir: null,
    } as AppDeps);
    let hold = false;
    let rewrite: ((request: Request, response: Response) => Promise<Response>) | undefined;
    const committed = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const server = await new Promise<ServerType>((resolve) => {
      const listener = serve(
        {
          hostname: "127.0.0.1",
          port: 0,
          fetch: async (incoming, env) => {
            let response = await app.fetch(incoming, env);
            if (rewrite) response = await rewrite(incoming, response);
            if (
              hold &&
              incoming.method === "POST" &&
              new URL(incoming.url).pathname === "/api/v1/runs"
            ) {
              hold = false;
              committed.resolve();
              await release.promise;
            }
            return response;
          },
        },
        () => resolve(listener),
      );
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture HTTP address");
    const url = `http://127.0.0.1:${address.port}`;
    const client = new OrbitClient({ url, token, pid: process.pid });
    writeFileSync(paths.daemonFile, JSON.stringify(client.info), { mode: 0o600 });
    let closed = false;
    const stop = async () => {
      if (closed) return;
      closed = true;
      release.resolve();
      bench.stop();
      await runs.stop();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        if ("closeAllConnections" in server) server.closeAllConnections();
      });
      store.close();
    };
    cleanup.push(stop);
    return {
      store,
      runs,
      client,
      admission,
      url,
      stop,
      committed,
      release,
      rewriteResponse: (transform: NonNullable<typeof rewrite>) => {
        rewrite = transform;
      },
      withholdResponse: () => {
        hold = true;
      },
    };
  }
  return { root, paths, boot, ...(await boot()) };
}
function post(url: string, body: unknown, folder?: string, signal?: AbortSignal) {
  return fetch(
    `${url}/api/v1/runs${folder === undefined ? "" : `?folder=${encodeURIComponent(folder)}`}`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    },
  );
}
function project(root: string) {
  const path = join(root, "project");
  mkdirSync(path);
  writeFileSync(join(path, "input.txt"), "Original snapshot\n");
  const git = (...args: string[]) => execFileSync("git", ["-C", path, ...args], { stdio: "pipe" });
  git("init", "-q");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "-qm",
    "fixture",
  );
  return path;
}

it("coalesces matching concurrent submissions before admission and binds raw input plus folder", async () => {
  const f = await fixture();
  const input = request();
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  cleanup.push(gate.resolve);
  f.admission.mockImplementation(async () => {
    entered.resolve();
    await gate.promise;
    return [];
  });
  const first = f.client.submit(input, "original");
  await entered.promise;
  const second = f.client.submit(input, "original");
  expect(
    (await post(f.url, { ...input, spec: { ...spec, name: "different" } }, "original")).status,
  ).toBe(409);
  expect((await post(f.url, input, "different-folder")).status).toBe(409);
  gate.resolve();
  const [a, b] = await Promise.all([first, second]);
  expect(a.id).toBe(b.id);
  expect(f.admission).toHaveBeenCalledOnce();
  expect(a.submission).toMatchObject({
    requestId: input.requestId,
    payloadDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
  });
  expect(a.spec).not.toHaveProperty("requestId");
  expect(a.spec).not.toHaveProperty("submission");
  expect(f.store.listRuns()).toHaveLength(1);
  expect(readdirSync(f.paths.runs)).toEqual([a.id]);
  expect(f.store.events(a.id).filter((event) => event.kind === "submitted")).toHaveLength(1);
  expect(a).toMatchObject({ state: "queued", lease: null, containerId: null });
});

it("recovers after a lost HTTP response, moved folder, SQLite restart and removed source", async () => {
  const f = await fixture();
  const source = project(f.root);
  const input = request({ ...spec, project: source });
  const abort = new AbortController();
  f.withholdResponse();
  const sent = post(f.url, input, "original", abort.signal);
  await f.committed.promise;
  abort.abort();
  await expect(sent).rejects.toThrow();
  f.release.resolve();
  const saved = (await f.client.runSubmission(input.requestId)).run;
  expect(saved?.code?.commit).toBeTruthy();
  if (!saved) throw new Error("Run was not persisted");
  await f.client.move([saved.id], "moved/later");
  expect((await f.client.submit(input, "original")).folder).toBe("moved/later");
  expect((await post(f.url, input, "moved/later")).status).toBe(409);
  expect(readFileSync(join(f.runs.dirs(saved.id).workspace, "input.txt"), "utf8")).toBe(
    "Original snapshot\n",
  );
  rmSync(source, { recursive: true });
  await f.stop();
  const restarted = await f.boot();
  restarted.admission.mockRejectedValue(
    new Error("Admission must not run for an accepted request"),
  );
  expect((await restarted.client.runSubmission(input.requestId)).run).toMatchObject({
    id: saved.id,
    folder: "moved/later",
  });
  expect((await restarted.client.submit(input, "original")).id).toBe(saved.id);
  expect(restarted.admission).not.toHaveBeenCalled();
  expect(restarted.store.listRuns()).toHaveLength(1);
  expect(readdirSync(f.paths.runs)).toEqual([saved.id]);
});

it("requires authentication and an exact valid request ID for uncached lookup", async () => {
  const f = await fixture();
  const input = request();
  expect((await fetch(`${f.url}/api/v1/runs/submissions/${input.requestId}`)).status).toBe(401);
  const missing = await fetch(`${f.url}/api/v1/runs/submissions/${input.requestId}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(missing.status).toBe(200);
  expect(missing.headers.get("cache-control")).toBe("no-store");
  expect(await missing.json()).toEqual({ run: null });
  expect(
    (
      await fetch(`${f.url}/api/v1/runs/submissions/not-a-uuid`, {
        headers: { authorization: `Bearer ${token}` },
      })
    ).status,
  ).toBe(400);
  expect(f.store.listRuns()).toEqual([]);
});

it("rejects flat identity and malformed envelopes without creating staging or Runs", async () => {
  const f = await fixture();
  const input = request();
  for (const body of [
    { ...spec, requestId: input.requestId },
    { ...input, extra: true },
    { spec },
    { requestId: "not-a-uuid", spec },
    { requestId: input.requestId, spec: {} },
    { requestId: input.requestId, command: ["true"], spec },
  ])
    expect((await post(f.url, body)).status).toBe(400);
  expect(f.admission).not.toHaveBeenCalled();
  expect(f.store.listRuns()).toEqual([]);
  expect(readdirSync(f.paths.runs)).toEqual([]);
});

it("keeps unkeyed submissions independent and treats omitted and empty folders identically", async () => {
  const f = await fixture();
  const input = request();
  const a = await f.client.submit(input);
  expect((await f.client.submit(input, "")).id).toBe(a.id);
  expect((await f.client.submit({ ...input, requestId: input.requestId.toUpperCase() })).id).toBe(
    a.id,
  );
  expect((await f.client.runSubmission(input.requestId.toUpperCase())).run?.id).toBe(a.id);
  const b = await f.client.submit(spec);
  const c = await f.client.submit(spec);
  expect(b.id).not.toBe(c.id);
  expect(b.submission).toBeUndefined();
  expect(c.submission).toBeUndefined();
  const legacy = await post(f.url, { ...spec, obsoleteField: "legacy" });
  expect(legacy.status).toBe(201);
  expect(await legacy.json()).not.toHaveProperty("spec.obsoleteField");
  expect(f.store.listRuns()).toHaveLength(4);
});

it("retries directory and database ID collisions without touching prior Runs", async () => {
  const f = await fixture();
  const input = request();
  const first = await f.runs.submit(input);
  expect(first.id).toMatch(/^\d{8}-\d{6}-[a-z0-9]{16}$/);
  const dirs = f.runs.dirs(first.id);
  writeFileSync(dirs.log, "original log");
  writeFileSync(dirs.metrics, "original metrics");
  const events = f.store.events(first.id);
  const row = { ...first, id: "db-only", submission: undefined };
  f.store.putRun(row);
  const next = request();
  const generate = vi.spyOn(ids, "newId").mockReturnValueOnce(first.id).mockReturnValueOnce(row.id);
  const second = await f.runs.submit(next);
  expect(second.id).not.toBe(first.id);
  expect(generate).toHaveBeenCalledTimes(3);
  expect((await f.runs.submit(next)).id).toBe(second.id);
  expect(f.runs.submission(input.requestId).run?.id).toBe(first.id);
  expect(f.store.events(first.id)).toEqual(events);
  expect(f.store.getRun(row.id)?.submission).toBeUndefined();
  expect(existsSync(f.runs.dirs(row.id).root)).toBe(false);
  expect(readFileSync(dirs.metrics, "utf8")).toBe("original metrics");
  generate.mockReturnValue(first.id);
  await expect(f.runs.submit(request())).rejects.toThrow(/unused ID/);
  expect(readFileSync(dirs.log, "utf8")).toBe("original log");
  expect(f.store.listRuns()).toHaveLength(3);
});

it("cleans unpublished staging after persistence failure and allows an explicit retry", async () => {
  const f = await fixture();
  const input = request({ ...spec, project: project(f.root) });
  vi.spyOn(console, "error").mockImplementation(() => {});
  const put = vi.spyOn(f.store, "putRun").mockImplementationOnce(() => {
    throw new Error("Synthetic write failure");
  });
  expect((await post(f.url, input)).status).toBe(500);
  expect(f.store.listRuns()).toEqual([]);
  expect(readdirSync(f.paths.runs)).toEqual([]);
  expect((await f.client.runSubmission(input.requestId)).run).toBeNull();
  put.mockRestore();
  const saved = await f.client.submit(input);
  expect(saved.code?.commit).toBeTruthy();
  expect(readdirSync(f.paths.runs)).toEqual([saved.id]);
});

it("preserves committed records and staging when an after-commit listener throws", async () => {
  const f = await fixture();
  const input = request();
  vi.spyOn(console, "error").mockImplementation(() => {});
  const fail = () => {
    throw new Error("Synthetic listener failure after commit");
  };
  f.runs.on("change", fail);
  try {
    await post(f.url, input);
  } finally {
    f.runs.off("change", fail);
  }
  const saved = (await f.client.runSubmission(input.requestId)).run;
  if (!saved) throw new Error("Committed Run was lost");
  expect(existsSync(f.runs.dirs(saved.id).root)).toBe(true);
  expect((await f.client.submit(input)).id).toBe(saved.id);
  expect(f.store.listRuns()).toHaveLength(1);
});

it.each([false, true])(
  "rechecks the SQLite identity after competing services stage candidates (conflict=%s)",
  async (conflict) => {
    const f = await fixture();
    const other = await f.boot();
    const input = request({ ...spec, project: project(f.root) });
    const different = conflict ? { ...input, spec: { ...input.spec, name: "other" } } : input;
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    cleanup.push(gate.resolve);
    let count = 0;
    for (const service of [f, other])
      service.admission.mockImplementation(async () => {
        if (++count === 2) entered.resolve();
        await gate.promise;
        return [];
      });
    const a = post(f.url, input);
    const b = post(other.url, different);
    await entered.promise;
    gate.resolve();
    const responses = await Promise.all([a, b]);
    expect(responses.map((response) => response.status).sort()).toEqual(
      conflict ? [201, 409] : [201, 201],
    );
    const winner = (await f.client.runSubmission(input.requestId)).run;
    if (!winner) throw new Error("No winner persisted");
    expect(f.store.listRuns()).toHaveLength(1);
    expect(other.store.listRuns()).toHaveLength(1);
    expect(readdirSync(f.paths.runs)).toEqual([winner.id]);
    expect(existsSync(join(f.runs.dirs(winner.id).workspace, "input.txt"))).toBe(true);
  },
);

it("recovers terminal Runs while retained and releases the key only after explicit record deletion", async () => {
  const f = await fixture();
  const input = request();
  const saved = await f.client.submit(input);
  await f.client.cancel(saved.id);
  const done = await f.client.get(saved.id);
  expect(done).toMatchObject({ state: "cancelled", cleanup: "done" });
  expect((await f.client.submit(input)).id).toBe(saved.id);
  expect((await f.client.runSubmission(input.requestId)).run?.id).toBe(saved.id);
  await f.client.deleteRuns([saved.id]);
  expect((await f.client.runSubmission(input.requestId)).run).toBeNull();
  expect((await f.client.submit(input)).id).not.toBe(saved.id);
  expect(f.store.listRuns()).toHaveLength(1);
});

it("fails closed against the legacy flat RunSpec-only admission boundary", async () => {
  const f = await fixture();
  const original = f.runs.submit.bind(f.runs);
  // Explicit old-service input decoder; the actual HTTP route and client still carry the envelope.
  vi.spyOn(f.runs, "submit").mockImplementation((input, options) =>
    original(RunSpec.parse(input), options),
  );
  expect((await post(f.url, request())).status).toBe(400);
  expect(f.store.listRuns()).toEqual([]);
  expect(readdirSync(f.paths.runs)).toEqual([]);
  expect((await f.client.submit(spec)).spec.command).toEqual(["true"]);
});

it("uses real HTTP from run CLI and exact lookup, without bypassing body conflicts", async () => {
  const f = await fixture();
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const invoke = (args: string[]) =>
    createProgram({ runDaemon: vi.fn() }, f.paths)
      .exitOverride()
      .configureOutput({ writeErr: () => {} })
      .parseAsync(args, { from: "user" });
  const id = randomUUID();
  const args = [
    "run",
    "--request-id",
    id,
    "--no-project",
    "--image",
    "fixture",
    "--name",
    "Original",
    "--json",
    "--",
    "true",
  ];
  await invoke(args);
  const run = (await f.client.runSubmission(id)).run;
  expect(run).toBeTruthy();
  f.admission.mockClear();
  await invoke(args);
  expect(f.admission).not.toHaveBeenCalled();
  await expect(
    invoke(args.map((value) => (value === "Original" ? "Changed" : value))),
  ).rejects.toThrow(/different|conflict/i);
  expect((await f.client.runSubmission(id)).run?.id).toBe(run?.id);
  await invoke(["submission", id, "--json"]);
  expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toMatchObject({
    run: { id: run?.id },
  });
  expect(f.store.listRuns()).toHaveLength(1);
});

it("never submits a held Run to an older endpoint that might ignore the manual flag", async () => {
  const f = await fixture();
  const paths: string[] = [];
  f.rewriteResponse(async (incoming, response) => {
    if (incoming.method === "POST") paths.push(new URL(incoming.url).pathname);
    return response;
  });
  const input = { ...spec, manual: true };
  await f.client.submit(input);
  await f.client.submit(request(input));
  expect(paths).toEqual(["/api/v1/runs/manual", "/api/v1/runs/manual"]);
  const invalid = await fetch(`${f.url}/api/v1/runs/manual`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(spec),
  });
  expect(invalid.status).toBe(400);
  expect(f.store.listRuns()).toHaveLength(2);
});

it("round-trips manual submission, placement preview and release over the CLI and HTTP", async () => {
  const f = await fixture();
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  const invoke = (args: string[]) =>
    createProgram({ runDaemon: vi.fn() }, f.paths)
      .exitOverride()
      .configureOutput({ writeErr: () => {} })
      .parseAsync(args, { from: "user" });
  const requestId = randomUUID();
  const args = [
    "run",
    "--request-id",
    requestId,
    "--manual",
    "--no-project",
    "--image",
    "fixture",
    "--",
    "true",
  ];
  await invoke(args);
  const held = (await f.client.runSubmission(requestId)).run;
  if (!held) throw new Error("manual run missing");
  expect(held.placement).toEqual({ mode: "manual" });
  await invoke(["place", held.id, "--auto", "--check", "--json"]);
  expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toMatchObject({ status: "ready" });
  expect((await f.client.get(held.id)).placement).toEqual({ mode: "manual" });
  await expect(invoke(["place", held.id, "--auto", "--node", "worker"])).rejects.toThrow(
    /choose one/,
  );
  await expect(invoke(["place", held.id, "--gpu-ids", "GPU-a", "--manual"])).rejects.toThrow(
    /requires/,
  );
  await invoke(["place", held.id, "--auto"]);
  await invoke(args);
  expect((await f.client.get(held.id)).placement).toEqual({ mode: "auto" });
  expect(f.store.listRuns()).toHaveLength(1);
  await f.stop();
  const rebooted = await f.boot();
  expect((await rebooted.client.runSubmission(requestId)).run).toMatchObject({
    id: held.id,
    placement: { mode: "auto" },
    spec: { manual: true },
  });
});

it.each(
  [
    ["run", "--check"],
    ["run", "--smoke", "true"],
    ["sweep", "-p", "x=1,2"],
  ].map((prefix) => ({ prefix })),
)(
  "rejects request identities for incompatible CLI flow $prefix before any Run admission",
  async ({ prefix }) => {
    const f = await fixture();
    const invoke = () =>
      createProgram({ runDaemon: vi.fn() }, f.paths)
        .exitOverride()
        .configureOutput({ writeErr: () => {} })
        .parseAsync(
          [
            ...prefix,
            "--request-id",
            randomUUID(),
            "--no-project",
            "--image",
            "fixture",
            "--",
            "echo",
            "{x}",
          ],
          { from: "user" },
        );
    await expect(invoke()).rejects.toThrow();
    expect(f.admission).not.toHaveBeenCalled();
    expect(f.store.listRuns()).toEqual([]);
  },
);

it.each(["missing", "wrong-key", "wrong-digest", "malformed"])(
  "retains the observed Run ID from a %s POST identity without retrying",
  async (mode) => {
    const f = await fixture();
    const input = request();
    let posts = 0;
    f.rewriteResponse(async (incoming, response) => {
      if (incoming.method !== "POST") return response;
      posts++;
      const original = Run.parse(await response.json());
      const body: Record<string, unknown> = { ...original };
      body.submission =
        mode === "missing"
          ? undefined
          : mode === "malformed"
            ? { requestId: input.requestId, payloadDigest: "invalid" }
            : {
                requestId: mode === "wrong-key" ? randomUUID() : input.requestId,
                payloadDigest:
                  mode === "wrong-key"
                    ? original.submission?.payloadDigest
                    : `sha256:${"0".repeat(64)}`,
              };
      return Response.json(body, { status: response.status });
    });
    const result = await f.client.submit(input).then(
      () => null,
      (error: unknown) => error,
    );
    const saved = f.store.listRuns()[0];
    expect(result).toBeInstanceOf(RunSubmissionProtocolError);
    expect(result).toMatchObject({ runId: saved?.id });
    expect(saved).toBeTruthy();
    expect(posts).toBe(1);
    expect(f.store.listRuns()).toHaveLength(1);
    expect(f.admission).toHaveBeenCalledOnce();
  },
);

it("retains a found malformed lookup ID and never turns it into a new POST", async () => {
  const f = await fixture();
  const input = request();
  const saved = await f.client.submit(input);
  let posts = 0;
  f.rewriteResponse(async (incoming, response) => {
    if (incoming.method === "POST") posts++;
    if (new URL(incoming.url).pathname.includes("/runs/submissions/"))
      return Response.json({
        run: { ...saved, submission: { requestId: input.requestId, payloadDigest: "invalid" } },
      });
    return response;
  });
  await expect(f.client.runSubmission(input.requestId)).rejects.toMatchObject({ runId: saved.id });
  await expect(f.client.submit(input)).rejects.toMatchObject({ runId: saved.id });
  expect(posts).toBe(0);
  expect(f.store.listRuns()).toHaveLength(1);
});

it("does not POST to a daemon whose request lookup endpoint is unavailable", async () => {
  const f = await fixture();
  let posts = 0;
  f.rewriteResponse(async (incoming, response) => {
    if (incoming.method === "POST") posts++;
    if (new URL(incoming.url).pathname.includes("/runs/submissions/"))
      return Response.json({ error: "Not found" }, { status: 404 });
    return response;
  });
  await expect(f.client.submit(request())).rejects.toMatchObject({ status: 404 });
  expect(posts).toBe(0);
  expect(f.admission).not.toHaveBeenCalled();
  expect(f.store.listRuns()).toEqual([]);
});

it("migrates the persistent unique identity index with an intact backup and ordinary Runs", async () => {
  const f = await fixture();
  const input = request();
  const saved = await f.client.submit(input);
  const ordinary = await f.client.submit(spec);
  await f.stop();
  const legacy = new DatabaseSync(f.paths.db);
  legacy.exec(
    "DROP INDEX bench_jobs_created; DROP INDEX runs_submission; PRAGMA user_version = 12",
  );
  legacy.close();
  const migrated = await f.boot();
  expect(migrated.store.getRun(ordinary.id)).toEqual(ordinary);
  expect(migrated.store.runBySubmission(input.requestId)).toEqual(saved);
  expect(() => migrated.store.putRun({ ...saved, id: "duplicate-identity" })).toThrow(/UNIQUE/);
  expect(migrated.store.getRun("duplicate-identity")).toBeNull();
  const backupPath = migrated.store.migrationBackup;
  if (!backupPath) throw new Error("Missing pre-migration backup");
  const backup = new DatabaseSync(backupPath, { readOnly: true });
  try {
    expect(backup.prepare("PRAGMA user_version").get()?.user_version).toBe(12);
    expect(
      backup.prepare("SELECT name FROM sqlite_master WHERE name='runs_submission'").all(),
    ).toEqual([]);
    expect(
      JSON.parse(String(backup.prepare("SELECT doc FROM runs WHERE id=?").get(ordinary.id)?.doc)),
    ).toEqual(ordinary);
    expect(backup.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
  } finally {
    backup.close();
  }
});

it("rejects retired Warm submissions and preflight without persisting an ordinary Run", async () => {
  const f = await fixture();
  const retired = { ...spec, timeoutMin: 10, warm: { idleTimeoutMin: 10 } };
  for (const input of [retired, { requestId: randomUUID(), spec: retired }]) {
    const response = await post(f.url, input);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("warm");
  }
  const check = await fetch(`${f.url}/api/v1/runs/check`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(retired),
  });
  expect(check.status).toBe(400);
  const filtered = await fetch(`${f.url}/api/v1/runs?warm=true`, {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(filtered.status).toBe(400);
  expect(f.admission).not.toHaveBeenCalled();
  expect(f.store.listRuns()).toEqual([]);
  for (const path of [
    "/runs/missing/warm",
    "/bench/gates",
    "/bench/transfer",
    "/bench/curricula",
    "/bench/scenarios",
  ]) {
    const response = await fetch(`${f.url}/api/v1${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(404);
  }
});
