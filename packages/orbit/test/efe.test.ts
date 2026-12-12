import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { handle } from "../src/bench/adapter.ts";
import { efeReward } from "../src/bench/efe.ts";
import {
  findHarborTasks,
  harborAdapter,
  harborOptions,
  harborSolveSpec,
} from "../src/bench/harbor.ts";
import { importEfeTrajectory } from "../src/bench/trajectory.ts";
import { AdapterTasksResponse, type Method } from "../src/contracts/index.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "orbit-efe-fixture-"));
  mkdirSync(join(root, "docs"));
  writeFileSync(join(root, "docs/core_set.toml"), '[[task]]\ntask = "robot"\n');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function fixture(id: string) {
  const dir = join(root, "tasks", "toy", id);
  mkdirSync(join(dir, "tests"), { recursive: true });
  writeFileSync(
    join(dir, "task.toml"),
    `[task]
name = "embodied-first-exam/${id}"
[metadata]
instance_seed = 2
protocol = "eai-standard/3.0"
[agent]
timeout_sec = 1800
[environment]
docker_image = "fixture"
${
  id.endsWith("-privileged")
    ? ""
    : `[[environment.mcp_servers]]
name = "efe-robot"
transport = "stdio"
command = "python3"
args = ["/opt/tools/efe_mcp/server.py"]`
}
[verifier]
environment_mode = "separate"
`,
  );
  writeFileSync(join(dir, "instruction.md"), "Synthetic task");
  writeFileSync(join(dir, "tests/test.sh"), "true");
  return dir;
}

it("selects all core modes exactly once, preserving configuration groups and opt-in MCP", () => {
  fixture("robot-standard");
  fixture("robot-privileged");
  fixture("other-realtime");
  const config = { efeSet: "core" };
  const listing = AdapterTasksResponse.parse(
    handle(harborAdapter, {
      protocol: 1,
      op: "tasks",
      benchmark: { path: root, name: "fixture", config },
    }),
  );
  expect(listing.tasks.map((t) => t.id)).toEqual(["robot-privileged", "robot-standard"]);
  expect(listing.official?.groupOnly).toBe(true);
  expect(listing.official?.groups?.["robot-standard"]).toContain("1800s");
  expect(listing.capabilities?.requires).toEqual(["mcp"]);
  const selected = findHarborTasks(root, { ...config, efeMode: "standard" });
  expect(selected).toHaveLength(1);
  const task = selected[0];
  if (!task) throw new Error("Fixture missing");
  const spec = harborSolveSpec(task, { agent: "codex", name: "codex" } as Method, root);
  expect(spec.timeoutMin).toBe(30);
  expect(spec.agentTask?.tools).toEqual([
    { name: "efe-robot", command: ["python3", "/opt/tools/efe_mcp/server.py"] },
  ]);
  expect(findHarborTasks(root, { efeSet: "all" })).toHaveLength(3);
  expect(findHarborTasks(root).find((t) => t.id === "robot-standard")?.reason).toContain(
    "mcp_servers",
  );
  expect(() => harborOptions({ efeMode: "standard" })).toThrow(/requires/);
});

it("refuses a changed MCP declaration and retains the default allowlist boundary", () => {
  const path = join(fixture("robot-standard"), "task.toml");
  writeFileSync(
    path,
    readFileSync(path, "utf8")
      .replace("/opt/tools/efe_mcp/server.py", "/tmp/another.py")
      .replace("[agent]", '[agent]\nnetwork_mode = "allowlist"'),
  );
  const reason = findHarborTasks(root, { efeSet: "core" })[0]?.reason;
  expect(reason).toContain("mcp_servers");
  expect(reason).toContain("allowlist");
});

it("does not calibrate a full oracle beyond its declared seeds", () => {
  const path = join(fixture("robot-standard"), "task.toml");
  const setSeeds = (seeds: string) =>
    writeFileSync(
      path,
      `${readFileSync(path, "utf8").split("\n[metadata.seeds]")[0]}\n[metadata.seeds]\n${seeds}`,
    );
  writeFileSync(
    path,
    readFileSync(path, "utf8").replace("[metadata]", '[metadata]\noracle = "full"'),
  );
  const oracle = () => findHarborTasks(root, { efeSet: "core" })[0]?.tags.oracle;
  expect(oracle()).toBe("full");
  setSeeds("allowed = [2, 3]");
  expect(oracle()).toBe("partial");
  setSeeds("allowed = {from = 2, to = 3}\noracle = [2, 3]");
  expect(oracle()).toBe("full");
  setSeeds('allowed = "any"');
  expect(oracle()).toBe("partial");
});

it("separates first-attempt success from final success and rejects missing or partial verdicts", () => {
  const write = (r: object) => writeFileSync(join(root, "reward.json"), JSON.stringify(r));
  write({ success: 1, resets: 1 });
  expect(efeReward(root, "standard", "1")).toEqual({ score: 1, first: 0 });
  expect(efeReward(root, "standard", "0")).toEqual({ score: 1, first: 1 });
  expect(efeReward(root, "privileged", "0")).toEqual({ score: 1 });
  write({ success: 0, resets: 1, first_success: 1 });
  expect(efeReward(root, "realtime", "1")).toEqual({ score: 0, first: 1 });
  for (const r of [
    { success: 0.5 },
    { success: 0, infra_error: 1 },
    { success: 0, grader_error: 1 },
    { success: 0, no_verdict: 1 },
    {},
  ]) {
    write(r);
    expect(() => efeReward(root, "standard", "0")).toThrow();
  }
});

it("imports protocol 3.0 MetaWorld+ final states without accepting unrelated sidecars", () => {
  const input = {
    goal: "toy",
    journal: "",
    messages: [],
    final: {
      protocol: "eai-standard/3.0",
      tool: "mw_tool",
      control_steps: 2,
      finalized: true,
      ended_by: "finish",
    },
  };
  expect(importEfeTrajectory(input).samples.at(-1)).toMatchObject({
    time: 0.025,
    terminated: true,
  });
  expect(() => importEfeTrajectory({ ...input, final: { ...input.final, tool: "other" } })).toThrow(
    /protocol/,
  );
});
