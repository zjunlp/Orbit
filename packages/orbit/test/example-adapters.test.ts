import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { catalogEntry, catalogHistory } from "../src/bench/catalog.ts";
import { supportedBenchmarks } from "../src/bench/library/benchmarks/index.ts";
import { toRunSpec } from "../src/bench/run-spec.ts";
import {
  AdapterSpecResponse,
  AdapterTasksResponse,
  AgentDefinition,
  Benchmark,
  GuiTrajectory,
  isCliMethod,
  Method,
  RunSpec,
  ScoreResult,
} from "../src/contracts/index.ts";
import { modelMatches } from "../src/resources/allocate.ts";
import { requireAgent } from "../test-support/agents.ts";

const adapterDirsRoot = fileURLToPath(
  new URL("../../../examples/bench-adapters/", import.meta.url),
);

/** Every adapter directory with its own Python tests runs them here; new adapters need no edit. */
const pythonAdapters = readdirSync(adapterDirsRoot, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .filter((name) => {
    const files = readdirSync(`${adapterDirsRoot}${name}/`);
    return files.includes("adapter.py") && files.some((f) => /^test_.*\.py$/.test(f));
  })
  .sort();

const adapterTimeoutMs = 10_000;
it.each(pythonAdapters)(
  "checks the %s Python adapter",
  (name) => {
    const dir = fileURLToPath(
      new URL(`../../../examples/bench-adapters/${name}/`, import.meta.url),
    );
    execFileSync("python3", ["-B", "-m", "unittest", "discover", "-s", dir], {
      encoding: "utf8",
      timeout: adapterTimeoutMs,
      stdio: "pipe",
    });
  },
  // Let the child process report its own timeout and stderr.
  adapterTimeoutMs + 1_000,
);

it.each([
  "legalbench",
  "lawbench",
  "healthbench",
  "longmemeval",
  "financebench",
  "swebench",
  "minif2f",
  "agentdojo",
  "appworld",
  "posttrainbench",
  "researchclawbench",
])("routes every admitted CLI and control through the %s adapter contract", (name) => {
  const dir = fileURLToPath(new URL(`../../../examples/bench-adapters/${name}/`, import.meta.url));
  const result = execFileSync(
    "python3",
    [
      "-B",
      "-c",
      `
import json, sys
sys.path.insert(0, sys.argv[1])
from test_adapter import AdapterTest
import adapter
fixture = AdapterTest()
fixture.setUp()
try:
    listing = adapter.tasks(fixture.req)
    plans = []
    for agent in ("codex", "claude-code", "dsh", "fixture-cli", "empty", "oracle"):
        if agent == "oracle" and agent not in listing["capabilities"]["methods"]:
            continue
        method = {"name": "native", "agent": agent}
        if agent not in ("empty", "oracle"):
            method["auth"] = "synthetic-profile"
        fixture.req["trial"]["method"] = method
        plans.append({"method": method, "response": adapter.solve(fixture.req)})
    print(json.dumps({"listing": listing, "task": fixture.req["trial"]["task"], "plans": plans}))
finally:
    fixture.doCleanups()
`,
      dir,
    ],
    { encoding: "utf8" },
  );
  const saved = JSON.parse(result);
  const benchmark = Benchmark.parse({
    name: `fixture-${name}`,
    adapter: `${dir}adapter.py`,
    path: "/fixture",
    createdAt: "",
    updatedAt: "",
  });
  const listing = AdapterTasksResponse.parse(saved.listing);
  expect(listing.capabilities?.methods).toContain("cli");
  expect(listing.tasks.find((task) => task.id === saved.task)?.supported).toBe(true);
  const custom = AgentDefinition.parse({
    name: "fixture-cli",
    install: { kind: "image", binary: "fixture-cli" },
    command: { run: ["fixture-cli", "{instruction}"] },
    origin: "user",
  });
  for (const plan of saved.plans) {
    const method = Method.parse(plan.method);
    const { spec } = AdapterSpecResponse.parse(plan.response);
    const cli = isCliMethod(method);
    expect(Boolean(spec.agentTask), method.agent).toBe(cli);
    const run = toRunSpec(spec, method, benchmark, "solve", () =>
      method.agent === custom.name ? custom : requireAgent(method.agent),
    );
    expect(run.network, method.agent).toBe(cli);
    if (method.agent === custom.name)
      expect(run.command).toEqual([
        ...(spec.agentTask?.wrapper ?? []),
        custom.name,
        spec.agentTask?.instruction,
      ]);
    if (name === "posttrainbench" && method.agent === "empty")
      expect(run.command).toEqual(["true"]);
  }
  const history = catalogHistory(
    benchmark,
    {
      at: "2026-11-17T00:00:00Z",
      data: listing,
      error: null,
      refreshing: false,
    },
    [],
  );
  const entry = catalogEntry(history, new Map(), []);
  expect(entry.identitySource).toBe("adapter");
  expect(supportedBenchmarks([entry]).find((row) => row.id === name)?.registrationNames).toEqual([
    benchmark.name,
  ]);
});

it.each([
  "legalbench",
  "lawbench",
  "mmau",
  "healthbench",
  "longmemeval",
  "financebench",
  "swebench",
  "minif2f",
])("plans the %s external method using the real Method and Run contracts", (name) => {
  const dir = fileURLToPath(new URL(`../../../examples/bench-adapters/${name}/`, import.meta.url));
  const method = Method.parse({
    name: "scripted",
    agent: "external",
    entrypoint: `python -c 'print("external path")'`,
  });
  const result = execFileSync(
    "python3",
    [
      "-B",
      "-c",
      `
import json, sys
sys.path.insert(0, sys.argv[1])
from test_adapter import AdapterTest
import adapter
fixture = AdapterTest()
fixture.setUp()
try:
    fixture.req["trial"]["method"] = json.loads(sys.argv[2])
    print(json.dumps(adapter.solve(fixture.req)))
finally:
    fixture.doCleanups()
`,
      dir,
      JSON.stringify(method),
    ],
    { encoding: "utf8" },
  );
  const { spec } = AdapterSpecResponse.parse(JSON.parse(result));
  const run = RunSpec.parse(spec);
  expect(run.command).toEqual(["python", "-c", 'print("external path")']);
  expect(run.network).toBe(true);
  expect(run.env?.ORBIT_TASK_FILE).toBe("/input/task.json");
});

it.each(["agentdojo", "appworld"])("plans %s tools with the real Run contract", (name) => {
  const dir = fileURLToPath(new URL(`../../../examples/bench-adapters/${name}/`, import.meta.url));
  const result = execFileSync(
    "python3",
    [
      "-B",
      "-c",
      `
import json, sys
sys.path.insert(0, sys.argv[1])
from test_adapter import AdapterTest
import adapter
fixture = AdapterTest()
fixture.setUp()
try:
    fixture.req["trial"]["method"] = {"agent": "external", "entrypoint": "python /adapter/tool.py info"}
    print(json.dumps(adapter.solve(fixture.req)))
finally:
    fixture.doCleanups()
`,
      dir,
    ],
    { encoding: "utf8" },
  );
  const { spec } = AdapterSpecResponse.parse(JSON.parse(result));
  const run = RunSpec.parse(spec);
  expect(run.services[0]?.networks).toEqual([]);
  expect(run.services[0]?.noNetwork).toBe(true);
  expect(run.services[0]?.collect).toEqual(["/evidence/trace.json"]);
  expect(run.mounts.map((m) => m.target)).toEqual([
    "/adapter/tool.py",
    "/adapter/tool_socket.py",
    "/ipc",
  ]);
});

it("plans a Cua desktop service with the real Run contract", () => {
  const dir = fileURLToPath(
    new URL("../../../examples/bench-adapters/cua-bench/", import.meta.url),
  );
  const result = execFileSync(
    "python3",
    [
      "-B",
      "-c",
      `
import json, sys
sys.path.insert(0, sys.argv[1])
from test_adapter import AdapterTest
fixture = AdapterTest()
fixture.setUp()
try:
    print(json.dumps({"spec": fixture.solve()}))
finally:
    fixture.doCleanups()
`,
      dir,
    ],
    { encoding: "utf8" },
  );
  const response = AdapterSpecResponse.parse(JSON.parse(result));
  const spec = RunSpec.parse(response.spec);
  expect(spec.trajectory).toEqual({ format: "atif", path: "native/trajectory.json" });
  expect(spec.services[0]?.healthcheck?.command).toEqual([
    "sh",
    "-c",
    "test -s /run/cua/env-token",
  ]);
  expect(spec.volumeMounts[0]?.mode).toBe("ro");
  expect(spec.services[0]?.collect).toEqual([]);
});

it.each(["webharbor.webvoyager", "online_mind2web"])(
  "plans the %s native service and judge phase with the real Run contract",
  (suite) => {
    const dir = fileURLToPath(
      new URL("../../../examples/bench-adapters/cua-lite/", import.meta.url),
    );
    const result = execFileSync(
      "python3",
      [
        "-B",
        "-c",
        `
import json, sys
from unittest.mock import patch
sys.path.insert(0, sys.argv[1])
import adapter
from test_web import WebAdapterTest
fixture = WebAdapterTest()
fixture.setUp()
try:
    request = fixture.request(sys.argv[2])
    with patch.object(adapter, 'settings', return_value=(fixture.root, request['benchmark']['config'], 10)), patch.object(adapter, 'readiness', return_value=None), patch.object(adapter, 'web_readiness', return_value=None):
        print(json.dumps(adapter.solve(request)))
finally:
    fixture.doCleanups()
`,
        dir,
        suite,
      ],
      { encoding: "utf8" },
    );
    const response = AdapterSpecResponse.parse(JSON.parse(result));
    const spec = RunSpec.parse(response.spec);
    expect(spec.services).toHaveLength(1);
    expect(spec.after?.command).toEqual(["python", "/adapter/judge.py"]);
    expect(spec.after?.passEnv).toEqual([]);
    expect(spec.services[0]?.healthcheck?.command[0]).toBe("python");
    expect(spec.services[0]?.env).not.toHaveProperty("OPENAI_API_KEY");
  },
);

it.each(["mobileworld", "osworld-v2"])(
  "checks saved %s fixture evidence against the shared score and GUI contracts",
  (name) => {
    const dir = fileURLToPath(
      new URL(`../../../examples/bench-adapters/${name}/`, import.meta.url),
    );
    const result = execFileSync(
      "python3",
      [
        "-B",
        "-c",
        `
import json, sys
sys.path.insert(0, sys.argv[1])
import adapter, evidence
from test_adapter import AdapterTests
fixture = AdapterTests()
fixture.setUp()
try:
    fixture.saved()
    report = evidence.validate(fixture.root)
    evidence.write(fixture.root / 'validation.json', report)
    request = {'trial': evidence.read(fixture.root / 'plan.json'),
               'solve': {'output': str(fixture.root)}, 'verify': {'output': str(fixture.root)}}
    print(json.dumps({'score': adapter.score(request),
                      'trajectory': evidence.read(fixture.root / 'trajectory-review.json')}))
finally:
    fixture.doCleanups()
`,
        dir,
      ],
      { encoding: "utf8" },
    );
    const saved = JSON.parse(result);
    const score = ScoreResult.parse(saved.score);
    const trajectory = GuiTrajectory.parse(saved.trajectory);
    expect(score.invalid).toBe(false);
    expect(score.score).toBe(0);
    expect(trajectory.steps[0]?.action).toBeNull();
    expect(score.review?.files.some((file) => file.kind === "trajectory")).toBe(true);
  },
);

it.each(["robodojo", "robolab"])(
  "keeps %s native semantics and RTX requirements through the actual contracts",
  (kind) => {
    const dir = fileURLToPath(
      new URL("../../../examples/bench-adapters/embodied/", import.meta.url),
    );
    const output = execFileSync(
      "python3",
      [
        "-S",
        "-B",
        "-c",
        `
import json, sys, tempfile
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import adapter
from orbit_embodied.binding import digest, seed_asset, resolve_binding
kind = sys.argv[2]
reference = json.loads((Path(sys.argv[1]) / "profiles" / (kind + "-native.json")).read_text())
env = reference["environment"]
task = env["tasks"][0]
env["tasks"] = [task]
env["assets"]["digest"] = "sha256:" + "a" * 64
if kind == "robodojo":
    env["layouts"] = {task: {"0": [{"id": 0, "file": "synthetic/layout_5.json", "digest": "sha256:" + "b" * 64}]}}
    env["unsupported"] = {}
reference["reference"]["files"] = {}
with tempfile.TemporaryDirectory() as folder:
    root = Path(folder)
    config = {"image": "sha256:" + "a" * 64, "reference": json.dumps(reference),
              "profileDigest": digest(reference), "implementationDigest": adapter.implementation_digest(),
              "simGpus": "1", "simGpuMemGB": "16", "renderer": "vulkan"}
    content = {"taskId": task, "benchmarkProfile": reference["id"], "initialStateId": "0",
               "initialStateDigest": seed_asset(reference, task), "environmentSeed": 0,
               "policySeed": 0, "repetition": 0}
    sample = {**content, "sampleId": digest(content)}
    profile = reference["benchmarkProfile"]
    request = {"benchmark": {"path": str(root), "config": config}, "trial": {
        "id": "synthetic-trial", "task": task, "sample": sample, "sampleRef": sample["sampleId"],
        "binding": resolve_binding(profile, profile, reference["observationMap"]),
        "method": {"policySnapshot": {"profile": profile}}, "staging": str(root / "staging")}}
    listing = adapter.tasks(request)
    solve = adapter.solve(request)
    request["solve"] = {"output": str(root / "output"), "run": {"id": "synthetic-run", "spec": {
        "params": {"sampleRef": sample["sampleId"], "task": task, "method": "hold", "phase": "solve"},
        "tags": {"trial": "synthetic-trial", "embodied_evidence": "2"}}}}
    request["trial"]["method"]["name"] = "hold"
    print(json.dumps({"listing": listing, "solve": solve, "verify": adapter.verify(request)}))
`,
        dir,
        kind,
      ],
      { encoding: "utf8", timeout: 10_000 },
    );
    const saved = JSON.parse(output);
    const listing = AdapterTasksResponse.parse(saved.listing);
    expect(listing.tasks).toHaveLength(1);
    expect(listing.capabilities?.embodied?.replanSteps).toBe(1);
    expect(listing.capabilities?.scoreKind).toBe(kind === "robodojo" ? "scalar" : "binary");
    const solve = RunSpec.parse(AdapterSpecResponse.parse(saved.solve).spec);
    expect(solve.resources.gpus).toBe(1);
    expect(solve.resources.gpuMemGB).toBe(16);
    if (kind === "robodojo") expect(solve.workdir).toBe("/workspace/RoboDojo");
    expect(solve.resources.gpuModels?.length).toBeGreaterThan(0);
    for (const card of ["NVIDIA GeForce RTX 3090", "NVIDIA L40S", "NVIDIA A10"])
      expect(modelMatches(card, solve.resources.gpuModels)).toBe(true);
    for (const card of ["NVIDIA A100", "NVIDIA H100"])
      expect(modelMatches(card, solve.resources.gpuModels)).toBe(false);
    const verify = RunSpec.parse(AdapterSpecResponse.parse(saved.verify).spec);
    expect(verify.resources.gpus).toBe(0);
    expect(verify.network).toBe(false);
    expect(verify.mounts.some((mount) => "dataset" in mount)).toBe(false);
  },
);
