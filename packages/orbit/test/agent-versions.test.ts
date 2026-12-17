// Release pinning and experiment export. Managed releases are local fixtures: the daemon's own Node
// binary stands in for a native CLI; no real Agent package is installed here.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { datasetsOf, experimentConfig } from "../src/bench/experiment.ts";
import { type PlanningDeps, resolveRevisions } from "../src/bench/planning.ts";
import { parseMethod } from "../src/cli/bench-jobs.ts";
import { rerunBody } from "../src/cli/experiment.ts";
import {
  BenchJob,
  type BenchJobDetail,
  BenchJobSubmission,
  ExperimentConfig,
  Method,
} from "../src/contracts/index.ts";
import { BUILTIN_SEEDS } from "../src/harness/definitions.ts";
import { definitionDigest } from "../src/harness/identity.ts";
import { AgentRegistry } from "../src/harness/registry.ts";
import { MANIFEST, pinInstallScript, pinningOf, releaseOf } from "../src/harness/versions.ts";

const root = mkdtempSync(join(tmpdir(), "orbit-agent-versions-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const nodeRelease = process.version.slice(1);

describe("release pinning", () => {
  it("pins npm and uv installers and refuses unknown installers", () => {
    const registry = new AgentRegistry("/nonexistent/agents.json");
    const pinned = Object.fromEntries(
      BUILTIN_SEEDS.filter((s) => s.install.kind === "install").map((s) => [
        s.name,
        s.install.kind === "install" ? pinInstallScript(s.install.script, "1.2.3") : null,
      ]),
    );
    expect(pinned.pi).toContain("@mariozechner/pi-coding-agent@1.2.3");
    expect(pinned.pi).not.toContain("@latest");
    expect(pinned["kimi-cli"]).toContain("uv tool install --python 3.13 kimi-cli==1.2.3");
    expect(pinned["mini-swe-agent"]).toContain("mini-swe-agent==1.2.3");
    expect(pinned.aider).toBeNull();
    const pi = registry.get("pi", "1.2.3");
    expect(pi?.version).toBe("1.2.3");
    expect(pi?.install.kind === "install" && pi.install.script).toContain("@1.2.3");
    expect(() => registry.get("aider", "1.0.0")).toThrow("cannot be pinned");
    expect(() => registry.get("pi", "1.0 ; rm")).toThrow();
    expect(pinningOf(registry.get("codex") as never)).toBe("host");
    expect(definitionDigest(registry.get("pi") as never)).not.toBe(definitionDigest(pi as never));
    expect(releaseOf("codex-cli 0.177.0")).toBe("0.177.0");
    expect(releaseOf("2.1.351 (Claude Code)")).toBe("2.1.351");
    expect(releaseOf("v24.18.0")).toBe("24.18.0");
    expect(releaseOf("unknown")).toBeNull();
  });

  it("runs an installed host release, or the default CLI when it is that release", async () => {
    const versions = join(root, "agent-versions");
    const dir = join(versions, "claude-code", nodeRelease);
    const bin = join(dir, "node_modules/@anthropic-ai/claude-code-linux-x64/claude");
    mkdirSync(dirname(bin), { recursive: true });
    symlinkSync(process.execPath, bin);
    writeFileSync(
      join(dir, MANIFEST),
      JSON.stringify({
        version: nodeRelease,
        path: dir,
        package: "@anthropic-ai/claude-code",
        cliVersion: process.version,
        installedAt: new Date().toISOString(),
      }),
    );
    const fallback = join(root, "claude-default");
    writeFileSync(fallback, "#!/bin/sh\necho '2.1.0 (Claude Code)'\n", { mode: 0o755 });
    const registry = new AgentRegistry(
      "/nonexistent/agents.json",
      { PATH: process.env.PATH, ORBIT_CLAUDE_BIN: fallback },
      versions,
    );
    const managed = registry.get("claude-code", nodeRelease);
    if (!managed) throw new Error("missing claude-code");
    expect((await registry.host(managed))?.version).toBe(process.version);
    expect((await registry.versions(managed)).installed.map((v) => v.version)).toEqual([
      nodeRelease,
    ]);
    const current = registry.get("claude-code", "2.1.0");
    expect((await registry.host(current as never))?.hostBin).toBe(fallback);
    const missing = await registry.info(registry.get("claude-code", "9.9.9") as never);
    expect(missing.available).toBe(false);
    expect(missing.detail).toContain("orbit agent install claude-code@9.9.9");
  });

  it("parses releases in --method and keeps them to CLI Agents", () => {
    expect(parseMethod("cx=codex@0.177.0,auth=p")).toEqual({
      name: "cx",
      agent: "codex",
      agentVersion: "0.177.0",
      auth: "p",
    });
    expect(parseMethod("cx=codex,auth=p,version=0.1.0").agentVersion).toBe("0.1.0");
    expect(() => parseMethod("cx=codex@1,version=2")).toThrow("conflicting");
    expect(Method.safeParse({ name: "o", agent: "oracle", agentVersion: "1.0.0" }).success).toBe(
      false,
    );
  });
});

describe("experiment config", () => {
  const at = "2026-12-17T00:00:00.000Z";
  const identity = { digest: `sha256:${"1".repeat(64)}`, exact: true, parts: {}, inexact: [] };
  const job = BenchJob.parse({
    id: "j1",
    spec: {
      name: "demo",
      benchmark: "legal",
      tasks: [],
      methods: [
        { name: "cx", agent: "codex", auth: "p", model: "gpt-x" },
        { name: "o", agent: "oracle" },
      ],
      seeds: 2,
      lineage: { cx: { note: "baseline", informedBy: [] } },
    },
    benchmarkSnapshot: {
      name: "legal",
      adapter: "/opt/adapter.py",
      path: "/data/legalbench/daec823/source",
      config: { data: "/data/legalbench/daec823/data", judgeModel: "m" },
      labels: { identity: { id: "legalbench", name: "LegalBench" } },
      createdAt: at,
      updatedAt: at,
    },
    benchmarkContent: { digest: `sha256:${"2".repeat(64)}`, shared: [], tasks: {} },
    revisions: {
      cx: {
        revision: "abcdefabcdef",
        basis: {
          agent: "codex",
          model: "gpt-x",
          effort: null,
          authKind: "api-key",
          cliVersion: "codex-cli 0.177.0",
          bundleDigest: null,
          entrypoint: null,
          config: null,
        },
        identity,
      },
    },
    source: { commit: "b46bf4f", describe: null, dirty: false },
    state: "done",
    createdAt: at,
    endedAt: at,
  });
  const trial = (task: string) => ({ task }) as never;
  const detail = {
    job,
    trials: [trial("t1"), trial("t2"), trial("t1")],
    summary: [],
  } as unknown as BenchJobDetail;
  const dataset = {
    name: "legalbench",
    path: "/data/legalbench/daec823",
    createdAt: at,
    version: "daec823",
    source: {
      ref: "legalbench",
      catalog: true,
      version: "daec823",
      resources: {},
      pulledAt: at,
      run: "r1",
    },
  };

  const meta = { version: "0.3.0", node: "n", exportedAt: at };
  it("round trips the same host executable, but requires exact identities for all agents", async () => {
    const cli = join(root, "codex");
    writeFileSync(cli, "#!/bin/sh\necho codex-cli 0.177.0\n", { mode: 0o755 });
    const agents = new AgentRegistry(join(root, "agents.json"), {
      ORBIT_CODEX_DIR: cli,
      PATH: "/usr/bin:/bin",
    });
    const deps = { agents } as PlanningDeps;
    const revisions = await resolveRevisions(deps, job.spec, {});
    const exp = experimentConfig([{ ...detail, job: { ...job, revisions } }], meta).jobs[0];
    if (!exp) throw new Error("missing job");
    const body = BenchJobSubmission.parse(rerunBody(exp, true));
    expect(body.expectedIdentities?.cx).toBe(revisions.cx?.identity?.digest);
    await expect(resolveRevisions(deps, body, body)).resolves.toBeDefined();
    exp.rerun.methods.push(Method.parse({ name: "other", agent: "pi", auth: "p" }));
    expect(() => rerunBody(exp, true)).toThrow("j1/other");
    exp.methods.push({
      ...(exp.methods[0] as (typeof exp.methods)[number]),
      name: "other",
      agent: "pi",
      identity: { ...identity, exact: false },
    });
    expect(() => rerunBody(exp, true)).toThrow("j1/other");
    expect(rerunBody(exp, false)).not.toHaveProperty("expectedIdentities");
  });

  it("reports observed versions without requesting unsupported host installs", () => {
    const spec = {
      ...job.spec,
      methods: [Method.parse({ name: "cx", agent: "my-agent", auth: "p" })],
    };
    const exported = experimentConfig([{ ...detail, job: { ...job, spec } }], meta).jobs[0];
    if (!exported) throw new Error("missing job");
    expect(exported.methods[0]?.agentVersion).toBe("0.177.0");
    expect(exported.rerun.methods[0]).not.toHaveProperty("agentVersion");
    expect(exported.datasets).toEqual([]);
    expect(exported.warnings.join(" ")).toContain("predates dataset snapshots");
  });

  it("records releases, dataset versions and a guarded rerun", () => {
    const benchmarkDigest = identity.digest;
    const b = job.benchmarkSnapshot;
    if (!b) throw new Error("missing benchmark");
    const datasets = datasetsOf(b, [
      dataset,
      { ...dataset, name: "child", path: `${b.path}/child` },
    ]);
    const config = experimentConfig([{ ...detail, job: { ...job, benchmarkDigest, datasets } }], {
      version: "0.3.0",
      node: "n",
      exportedAt: at,
    });
    const [exported] = config.jobs;
    if (!exported) throw new Error("missing job");
    expect(exported.methods[0]).toMatchObject({
      agentVersion: "0.177.0",
      pinned: false,
      cliVersion: "codex-cli 0.177.0",
      auth: "p",
      authKind: "api-key",
      lineage: { note: "baseline" },
    });
    expect(exported.datasets).toEqual([
      expect.objectContaining({
        name: "legalbench",
        version: "daec823",
        usedBy: ["path", "config.data"],
      }),
    ]);
    expect(exported.datasets[0]?.source).not.toHaveProperty("run");
    expect(exported.tasks).toMatchObject({ count: 2, ids: ["t1", "t2"], seeds: 2 });
    expect(exported.rerun).toMatchObject({
      tasks: ["t1", "t2"],
      seeds: 2,
      expectedBenchmarkDigest: benchmarkDigest,
      expectedBenchmarkContentDigest: job.benchmarkContent?.digest,
      lineage: {},
    });
    expect(exported.rerun.methods[0]).toMatchObject({ agent: "codex", agentVersion: "0.177.0" });
    expect(exported.rerun.methods[1]).not.toHaveProperty("agentVersion");
    expect(config.setup).toEqual([
      "orbit pull legalbench@daec823",
      "orbit agent install codex@0.177.0   # unless it is the default CLI",
      "orbit bench prepare legalbench --name legal   # unless legal is registered",
      "orbit bench rerun <this file>   # --check first; --strict also pins exact identities",
    ]);
    expect(JSON.stringify(config)).not.toContain("secret");
    const roundTrip = ExperimentConfig.parse(parse(stringify(config)));
    expect(rerunBody(roundTrip.jobs[0] as never, false)).not.toHaveProperty("expectedIdentities");
    expect(rerunBody(roundTrip.jobs[0] as never, true).expectedIdentities).toEqual({
      cx: identity.digest,
    });
  });

  it("warns when a release or the benchmark content cannot be pinned", () => {
    const unpinned = {
      ...detail,
      job: {
        ...job,
        benchmarkContent: undefined,
        benchmarkContentIssue: "unreadable",
        spec: { ...job.spec, methods: [{ name: "p", agent: "pi", auth: "p" }] },
        revisions: {},
      },
    } as unknown as BenchJobDetail;
    const [exported] = experimentConfig([unpinned], {
      version: "0.3.0",
      node: "n",
      exportedAt: at,
    }).jobs;
    expect(exported?.warnings.join("\n")).toContain("release is unknown");
    expect(exported?.warnings.join("\n")).toContain("unreadable");
    expect(exported?.rerun).not.toHaveProperty("expectedBenchmarkContentDigest");
  });
});
