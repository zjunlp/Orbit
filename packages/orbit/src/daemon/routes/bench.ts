import { randomUUID } from "node:crypto";
import type { Context, Hono } from "hono";
import { scaffoldBenchmark } from "../../bench/adapters/scaffold.ts";
import { BenchSubmissionConflict, JobDeletionConflict } from "../../bench/service.ts";
import { BenchInitRequest } from "../../contracts/bench-init.ts";
import type {
  BenchCompare,
  BenchJob,
  BenchJobDetail,
  BenchJobSummaryList,
  BenchReport,
  BenchReportVersion,
  MethodList,
  PolicyList,
} from "../../contracts/index.ts";
import {
  BenchDeleteJob,
  BenchJobFilter,
  BenchLabels,
  type Benchmark,
  PolicyDefinition,
} from "../../contracts/index.ts";
import { executionPolicySnapshot } from "../../harness/policies.ts";
import { contentDigest } from "../../lib/content-digest.ts";
import { NotFoundError, UserError } from "../../lib/errors.ts";
import type { AppDeps } from "../app.ts";
import { num } from "../http.ts";

export function registerBenchRoutes(api: Hono, deps: AppDeps): void {
  const { bench, benchmarks } = deps;
  const generation = randomUUID();
  // Only for views derived entirely from stored records. Keep each daemon and query distinct.
  function snapshot(
    c: Context,
    key: string[],
    read: () => BenchJobDetail | BenchCompare | BenchJobSummaryList | MethodList,
  ) {
    c.header("Cache-Control", "no-store");
    if (deps.store.db.isTransaction) return c.json(read());
    const tag = `"${contentDigest([generation, key, deps.store.readVersion()])}"`;
    const condition = c.req.header("if-none-match");
    const unchanged = condition
      ?.split(",")
      .some((value) => value.trim().replace(/^W\//, "") === tag);
    if (unchanged) {
      c.header("ETag", `W/${tag}`);
      return c.body(null, 304);
    }
    const result = read();
    c.header("ETag", `W/${tag}`);
    return condition?.trim() === "*" ? c.body(null, 304) : c.json(result);
  }
  api.post("/bench/init", async (c) =>
    c.json(await scaffoldBenchmark(deps.paths, BenchInitRequest.parse(await c.req.json())), 201),
  );
  api.get("/policies", (c) => {
    const policies = bench.policies.list();
    const policyDigests = Object.fromEntries(
      policies.map((policy) => [policy.name, contentDigest(executionPolicySnapshot(policy))]),
    );
    return c.json<PolicyList>({ policies, policyDigests });
  });
  api.post("/policies", async (c) =>
    c.json(bench.policies.put(PolicyDefinition.parse(await c.req.json())), 201),
  );
  api.delete("/policies/:name", (c) => {
    if (!bench.policies.remove(c.req.param("name"))) throw new NotFoundError("policy not found");
    return c.json({ ok: true });
  });
  // Benchmarks: registered checkouts, jobs of trials, and method comparison.
  api.get("/benchmarks", (c) =>
    c.json<{ benchmarks: Benchmark[] }>({ benchmarks: benchmarks.list() }),
  );
  api.post("/benchmarks/check", async (c) =>
    c.json(await bench.library.checkRegistration(await c.req.json())),
  );
  api.post("/benchmarks", async (c) => {
    const createOnly = c.req.query("createOnly");
    if (createOnly !== undefined && createOnly !== "true" && createOnly !== "false")
      throw new UserError("createOnly must be true or false");
    return c.json(
      await bench.library.register(await c.req.json(), { createOnly: createOnly === "true" }),
      201,
    );
  });
  api.get("/bench/resources", (c) => c.json(bench.library.preparation.catalog()));
  api.get("/bench/resources/:family/guide", (c) =>
    c.json(bench.library.preparation.guide(c.req.param("family"))),
  );
  api.post("/bench/resources/:family/plan", async (c) =>
    c.json(bench.library.preparation.preview(c.req.param("family"), await c.req.json())),
  );
  api.post("/bench/resources/:family/prepare", async (c) =>
    c.json(await bench.library.preparation.submit(c.req.param("family"), await c.req.json()), 201),
  );
  api.get("/bench/preparations/:id", async (c) =>
    c.json(await bench.library.preparation.status(c.req.param("id"))),
  );
  // `orbit pull`: the dataset catalog, pull previews and pull Runs.
  const pullRequest = async (req: Request) => {
    const body = (await req.json()) as { ref?: unknown } | null;
    if (typeof body?.ref !== "string" || !body.ref.trim()) throw new UserError("ref is required");
    const { ref, ...input } = body;
    return { ref, input };
  };
  api.get("/datasets/catalog", (c) => c.json(bench.library.pulls.catalog()));
  api.post("/datasets/pull/plan", async (c) => {
    const { ref, input } = await pullRequest(c.req.raw);
    return c.json(bench.library.pulls.preview(ref, input));
  });
  api.post("/datasets/pull", async (c) => {
    const { ref, input } = await pullRequest(c.req.raw);
    return c.json(await bench.library.pulls.submit(ref, input), 201);
  });
  api.get("/datasets/pulls/:id", async (c) =>
    c.json(await bench.library.pulls.status(c.req.param("id"))),
  );
  api.delete("/benchmarks/:name", (c) => {
    if (!bench.library.unregister(c.req.param("name")))
      throw new NotFoundError("benchmark not found");
    return c.json({ ok: true });
  });
  api.get("/benchmarks/:name/tasks", async (c) =>
    c.json(await bench.taskList(c.req.param("name"), c.req.query("method"))),
  );
  api.post("/benchmarks/:name/split", async (c) =>
    c.json(await bench.split(c.req.param("name"), await c.req.json())),
  );
  api.patch("/benchmarks/:name/labels", async (c) =>
    c.json(bench.library.label(c.req.param("name"), BenchLabels.parse(await c.req.json()))),
  );
  api.get("/bench/compatibility", async (c) => {
    const name = c.req.query("benchmark");
    if (name !== undefined && !name.trim()) throw new UserError("benchmark must not be empty");
    return c.json(
      name === undefined ? bench.compatibility() : await bench.benchmarkCompatibility(name),
    );
  });
  api.get("/methods", (c) => {
    const metric = c.req.query("metric");
    return snapshot(c, metric === undefined ? ["methods"] : ["methods", metric], () =>
      bench.methods(metric),
    );
  });
  api.get("/bench/catalog", (c) => {
    if (c.req.query("static") === "1")
      return c.json({ entries: [], supported: bench.library.supported() });
    return c.json(bench.catalog((c.req.query("refresh") ?? "").split(",").filter(Boolean)));
  });
  async function submitted(c: Context, job: Promise<BenchJob>) {
    try {
      return c.json(await job, 201);
    } catch (error) {
      if (error instanceof BenchSubmissionConflict) return c.json({ error: error.message }, 409);
      throw error;
    }
  }
  api.post("/bench/calibrations", async (c) => submitted(c, bench.calibrate(await c.req.json())));
  api.get("/bench/jobs", (c) => {
    const view = c.req.query("view") ?? "full";
    if (view !== "summary" && view !== "methods" && view !== "full")
      throw new UserError("use view=summary, view=methods or view=full");
    const before = c.req.query("before");
    const filter = BenchJobFilter.parse({
      limit: num(c.req.query("limit"), 200),
      before: before ? JSON.parse(before) : undefined,
      search: c.req.query("search"),
      state: c.req.query("state"),
    });
    if (view === "methods") return c.json(bench.jobMethods(filter.limit, filter));
    if (view === "summary")
      return snapshot(c, ["summary", JSON.stringify(filter)], () =>
        bench.jobSummaries(filter.limit, filter),
      );
    return c.json(bench.jobs(filter.limit, filter));
  });
  api.post("/bench/jobs/check", async (c) =>
    c.json(await bench.check(await c.req.json(), { folder: c.req.query("folder") })),
  );
  api.post("/bench/jobs", async (c) =>
    submitted(c, bench.submit(await c.req.json(), { folder: c.req.query("folder") })),
  );
  api.get("/bench/submissions/:requestId", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(bench.submission(c.req.param("requestId")));
  });
  api.get("/bench/jobs/:id", (c) => {
    const view = c.req.query("view") ?? "full";
    const id = c.req.param("id");
    if (view === "job") return c.json(bench.jobRecord(id));
    const table = c.req.query("display") === "table";
    if (view === "wait") {
      c.header("Cache-Control", "no-store");
      return c.json(bench.pollJob(id, table));
    }
    if (view !== "full") throw new UserError("use view=job, view=wait or view=full");
    return snapshot(c, [table ? "table" : "detail", id], () => bench.job(id, table));
  });
  api.get("/bench/jobs/:id/tasks-file", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(bench.taskFile(c.req.param("id")));
  });
  api.get("/bench/experiment-config", (c) =>
    c.json(bench.experimentConfig(c.req.queries("job") ?? [])),
  );
  api.get("/bench/jobs/:id/timeline", (c) => c.json(bench.timeline(c.req.param("id"))));
  api.post("/bench/schedule-trace", async (c) => {
    c.header("Cache-Control", "no-store");
    const data = await bench.scheduleTrace(await c.req.json(), c.req.raw.signal);
    return c.body(data, 200, { "Content-Type": "application/json; charset=utf-8" });
  });
  api.get("/bench/jobs/:id/reports", (c) => {
    c.header("Cache-Control", "no-store");
    const id = c.req.param("id");
    const revision = c.req.query("revision");
    const view = c.req.query("view");
    if (view !== undefined) {
      if (view !== "versions" || revision !== undefined)
        throw new UserError("use view=versions without a revision to list report versions");
      return c.json<{ reports: BenchReportVersion[] }>({ reports: bench.reportVersions(id) });
    }
    if (revision === undefined)
      return c.json<{ reports: BenchReport[] }>({ reports: bench.reports(id) });
    if (
      revision !== "latest" &&
      (!/^[1-9]\d*$/.test(revision) || !Number.isSafeInteger(Number(revision)))
    )
      throw new UserError("revision must be latest or a positive integer");
    const report = bench.report(id, revision === "latest" ? undefined : Number(revision));
    return c.json<{ reports: BenchReport[] }>({ reports: report ? [report] : [] });
  });
  api.post("/bench/jobs/:id/cancel", async (c) => c.json(await bench.cancel(c.req.param("id"))));
  api.post("/bench/jobs/:id/consolidate", async (c) =>
    c.json(await bench.consolidate(c.req.param("id"), await c.req.json())),
  );
  api.post("/bench/jobs/:id/rescore", async (c) => {
    if (new URL(c.req.url).searchParams.size)
      throw new UserError("Put rescore filters in the JSON body using tasks, methods or trials.");
    const text = await c.req.text();
    return c.json(bench.rescore(c.req.param("id"), text ? JSON.parse(text) : {}));
  });
  api.post("/bench/jobs/:id/delete", async (c) => {
    const expected = BenchDeleteJob.parse(await c.req.json());
    try {
      return c.json(await bench.deleteJob(c.req.param("id"), expected));
    } catch (error) {
      if (error instanceof JobDeletionConflict) return c.json({ error: error.message }, 409);
      throw error;
    }
  });
  api.delete("/bench/jobs/:id", async (c) => c.json(await bench.deleteJob(c.req.param("id"))));
  api.get("/bench/usage", (c) =>
    c.json(bench.usage((c.req.query("jobs") ?? "").split(",").filter(Boolean))),
  );
  api.get("/bench/compare", (c) => {
    const ids = (c.req.query("jobs") ?? "").split(",").filter(Boolean);
    return snapshot(c, ["compare", ...ids], () => bench.compare(ids));
  });
}
