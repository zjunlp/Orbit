// Explicit metadata doubles isolate declaration/profile admission; no Agent or model is invoked.
import { expect, it, vi } from "vitest";
import { agentCompatibility } from "../src/bench/hub.ts";
import { BenchmarkLibrary } from "../src/bench/library/index.ts";
import { checkMethod, type PlanningDeps } from "../src/bench/planning.ts";
import { BenchService } from "../src/bench/service.ts";
import { type AuthProfile, BenchCapabilities, type Method } from "../src/contracts/index.ts";
import { builtinRegistry } from "../src/harness/registry.ts";

it("targeted admission and submit share MCP, requires, auth-kind and harness rules", async () => {
  const original = builtinRegistry().get("codex");
  if (!original) throw new Error("missing built-in codex definition");
  const def = structuredClone(original);
  def.auth.kinds = ["api-key"];
  const profiles: AuthProfile[] = [];
  const service = Object.create(BenchService.prototype) as BenchService;
  const agents = { list: () => [def], get: () => def };
  const auth = {
    list: () => profiles,
    get: (name: string) => {
      const profile = profiles.find((p) => p.name === name);
      return profile ? { profile } : null;
    },
  };
  const library = Object.create(BenchmarkLibrary.prototype) as BenchmarkLibrary;
  Object.assign(service, { agents, library, deps: { auth }, planning: { agents, auth } });
  vi.spyOn(library, "benchmark").mockReturnValue({ name: "fixture" } as ReturnType<
    BenchService["library"]["benchmark"]
  >);
  const caps = BenchCapabilities.parse({
    methods: ["cli"],
    conditions: {},
    scoreKind: "binary",
    rescore: "score",
  });
  vi.spyOn(library, "previewInfo").mockImplementation(async () => ({
    tasks: [{ id: "one", title: null, supported: true, reason: null, tags: {} }],
    metrics: [],
    capabilities: caps,
  }));
  const method = { name: "m", agent: "codex", auth: "profile" };
  const check = (requires = caps.requires) =>
    checkMethod({ agents, auth } as unknown as PlanningDeps, method as Method, requires);
  const state = async () => (await service.benchmarkCompatibility("fixture")).rows[0]?.cells.codex;
  expect(await state()).toMatchObject({ state: "needs-auth" });
  expect(check).toThrow("auth profile not found");
  const profile = { name: "profile", harness: "codex", kind: "login" } as AuthProfile;
  profiles.push(profile);
  expect(await state()).toMatchObject({ state: "needs-auth" });
  expect(check).toThrow("does not support login");
  profile.kind = "api-key";
  profile.harness = "claude-code";
  expect(await state()).toMatchObject({ state: "needs-auth" });
  expect(check).toThrow("not codex");
  profile.harness = "codex";
  expect(await state()).toMatchObject({ state: "allowed" });
  expect(check).not.toThrow();
  caps.requires = ["mcp"];
  def.command.mcp = { kind: "none" };
  expect(await state()).toMatchObject({ state: "blocked", reason: expect.stringContaining("MCP") });
  expect(check).toThrow("MCP");
  caps.requires = ["multiTurn"];
  def.capabilities.multiTurn = false;
  expect(await state()).toMatchObject({
    state: "blocked",
    reason: expect.stringContaining("multiTurn"),
  });
  expect(check).toThrow("multiTurn");
  def.capabilities.multiTurn = true;
  delete def.command.resume;
  expect(await state()).toMatchObject({
    state: "blocked",
    reason: expect.stringContaining("resume"),
  });
  expect(check).toThrow("resume");
  caps.requires = [];
  def.command.run = ["synthetic", "{instruction}"];
  expect(() =>
    checkMethod(
      { agents, auth } as unknown as PlanningDeps,
      { ...method, effort: "high" } as Method,
      [],
      undefined,
      true,
    ),
  ).toThrow("effort");
  const restricted = {
    id: "a",
    supported: true,
    reason: null,
    title: null,
    tags: {},
    methodLimit: { methods: ["oracle", "empty"], reason: "controls only" },
  };
  const tasks = [restricted];
  vi.mocked(library.previewInfo).mockResolvedValue({ tasks, metrics: [], capabilities: caps });
  expect(await state()).toMatchObject({
    state: "blocked",
    reason: expect.stringContaining("controls only"),
  });
  tasks.push({ ...restricted, id: "b", methodLimit: { methods: ["cli"], reason: "CLI only" } });
  expect(await state()).toMatchObject({ state: "allowed", eligibleTasks: 1, totalTasks: 2 });
  expect(agentCompatibility(def, undefined, profiles)).toMatchObject({ state: "unknown" });
});
