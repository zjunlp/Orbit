import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import { BenchService } from "../src/bench/service.ts";
import { registerBench } from "../src/cli/bench.ts";
import {
  formatCatalog,
  parseCatalogFilters,
  registerBenchCatalog,
  selectCatalog,
} from "../src/cli/bench-catalog.ts";
import type { OrbitClient } from "../src/client/index.ts";
import {
  type BenchCatalog,
  CatalogEntry,
  type SupportedBenchmark,
} from "../src/contracts/index.ts";
import { builtinRegistry } from "../src/harness/registry.ts";

const family: SupportedBenchmark = {
  id: "sample",
  name: "Sample benchmark",
  description: "Official multi-track protocol",
  taxonomyGroups: [
    { label: "Browser text", taxonomy: { modalities: ["text"], platforms: ["browser"] } },
    { label: "Desktop images", taxonomy: { modalities: ["image"], platforms: ["desktop"] } },
  ],
  integrations: [{ name: "native", scope: "Independent grader", url: "https://example.com/route" }],
  verification: { detail: "Sampled only", url: "https://example.com/evidence" },
  suites: ["track-one"],
  registrationNames: [],
};
const catalog: BenchCatalog = { supported: [family], entries: [] };

describe("benchmark catalog CLI", () => {
  it("matches any integration while retaining the other routes and legacy data", () => {
    const both: SupportedBenchmark = {
      ...family,
      registrationNames: ["my-setup"],
      integrations: family.integrations.flatMap((route) => [
        { ...route, execution: "native" as const, registrationNames: ["my-setup"] },
        { ...route, execution: "policy" as const, registrationNames: [] },
      ]),
    };
    const sample = { supported: [both, { ...family, id: "older" }], entries: [] };
    expect(selectCatalog(sample, { execution: "policy" }).supported).toEqual([both]);
    expect(selectCatalog(sample, { execution: "native" }).supported).toEqual([both]);
    const search = "MY-SETUP grader";
    expect(selectCatalog(sample, { search, execution: "native" }).supported).toEqual([both]);
    expect(selectCatalog(sample, { search, execution: "policy" }).supported).toEqual([]);
    expect(selectCatalog(sample, { execution: "harbor" }).supported).toEqual([]);
    expect(selectCatalog(sample, {}).supported).toHaveLength(2);
  });
  it("requires one profile to satisfy all fields, with OR inside a field", () => {
    expect(
      selectCatalog(catalog, { filter: ["modalities=image", "platforms=browser"] }).supported,
    ).toEqual([]);
    expect(
      selectCatalog(catalog, {
        filter: ["modalities=image", "modalities=text", "platforms=browser"],
      }).supported,
    ).toHaveLength(1);
  });
  it.each([
    "unknown=text",
    "modalities=unknown",
    "modalities=",
    "=text",
    "modalities=text=extra",
    "modalities= ",
  ])("rejects invalid filter %s", (filter) => {
    expect(() => parseCatalogFilters([filter])).toThrow();
  });
  it("searches words across route, label, suite and protocol text, ignoring case", () => {
    expect(
      selectCatalog(catalog, { search: "OFFICIAL browser grader track-one" }).supported,
    ).toHaveLength(1);
    expect(selectCatalog(catalog, { search: "official missing" }).supported).toEqual([]);
    expect(selectCatalog(catalog, { registered: true }).supported).toEqual([]);
    expect(formatCatalog(selectCatalog(catalog, { family: "missing" }), true)).toBe(
      "no matching benchmark families",
    );
  });
  it("parses the command through the client and preserves the catalog JSON envelope", async () => {
    const command = new Command();
    const benchCatalog = vi.fn().mockResolvedValue(catalog);
    const print = vi.fn();
    registerBenchCatalog(command, async () => ({ benchCatalog }) as unknown as OrbitClient, print);
    await command.parseAsync(["catalog", "sample", "--filter", "platforms=browser", "--json"], {
      from: "user",
    });
    expect(benchCatalog).toHaveBeenCalledOnce();
    expect(print.mock.calls[0]?.slice(0, 2)).toEqual([true, catalog]);
  });
  it("returns only explicitly associated local registrations without implying readiness", () => {
    const entries = ["registered-sample", "custom"].map((name) => ({
      benchmark: { name },
    })) as BenchCatalog["entries"];
    const local: BenchCatalog = {
      supported: [{ ...family, registrationNames: ["registered-sample"] }],
      entries,
    };
    const selected = selectCatalog(local, { registered: true });
    expect(selected.supported).toHaveLength(1);
    expect(selected.entries.map((entry) => entry.benchmark.name)).toEqual(["registered-sample"]);
    expect(formatCatalog(selected, false)).toContain("does not establish resource readiness");
  });
  it("explains matching, other and unknown setup evidence without dropping history", () => {
    const local = CatalogEntry.parse({
      benchmark: {
        name: "sample",
        adapter: "harbor",
        path: "/fixture",
        createdAt: "",
        updatedAt: "",
      },
      identity: { id: "sample", name: "Sample benchmark" },
      identitySource: "label",
      listing: null,
      capabilities: null,
      listingError: null,
      refreshing: false,
      calibrations: [],
      methods: [],
      jobs: 4,
      setupEvidence: { matchingJobs: 1, otherJobs: 2, unknownJobs: 1 },
    });
    const result = { supported: [{ ...family, registrationNames: ["sample"] }], entries: [local] };
    const text = formatCatalog(result, true);
    expect(text).toContain("Runtime: TS runtime retired — re-register with harborPython");
    const bridge = {
      ...local,
      benchmark: {
        ...local.benchmark,
        adapter: "/fixture/adapter.ts",
        config: { runtime: "official", harborPython: "/fixture/python", harborVersion: "0.27.0" },
      },
    };
    expect(formatCatalog({ ...result, entries: [bridge] }, true)).toContain(
      "Runtime: official Harbor 0.27.0",
    );
    expect(text).toContain("0 recorded calibration(s) with matching registered settings");
    expect(text).toContain("1 matching settings; 2 other settings; 1 without a saved setup");
    expect(text).toContain("orbit bench jobs");
  });

  it("keeps list output compact and includes sources and setup in details", () => {
    expect(formatCatalog(catalog, false)).not.toContain(family.description);
    const detail = formatCatalog(catalog, true);
    expect(detail).toContain(family.description);
    expect(detail).toContain(family.verification.url);
    expect(detail).toContain("orbit bench resources sample");
  });
});

it("applies global and per-task method restrictions without dropping tasks or changing the source", async () => {
  const base = { supported: true, reason: null, title: null, tags: {} };
  const tasks = [
    { ...base, id: "all" },
    {
      ...base,
      id: "limited",
      methodLimit: { methods: ["oracle", "empty"], reason: "controls only" },
    },
    { ...base, id: "missing", supported: false, reason: "missing image" },
  ];
  const registry = builtinRegistry();
  const service = Object.create(BenchService.prototype) as BenchService;
  const capabilities = {
    methods: ["cli", "oracle", "empty"],
    requires: [],
    solveBackend: "process",
  };
  Object.assign(service, {
    library: { taskList: async () => ({ tasks, capabilities }) },
    agents: {
      get: (name: string) =>
        name === "custom-cli" ? { ...registry.get("codex"), name } : registry.get(name),
    },
  });
  const client = { benchInfo: service.taskList.bind(service) };
  const run = async (command: string, ...flags: string[]) => {
    const program = new Command();
    const print = vi.fn();
    registerBench(program, async () => client as unknown as OrbitClient, print);
    await program.parseAsync(["bench", command, "fixture", "--json", ...flags], { from: "user" });
    return print.mock.calls[0]?.[1];
  };
  expect(await run("coverage", "--method", "custom-cli")).toMatchObject({ total: 3, supported: 1 });
  expect(await run("coverage", "--method", "dsh")).toMatchObject({ total: 3, supported: 0 });
  expect(await run("coverage", "--method", "oracle")).toMatchObject({ total: 3, supported: 2 });
  expect(await run("coverage", "--method", "policy")).toMatchObject({ total: 3, supported: 0 });
  expect(await run("tasks", "--method", "codex")).toMatchObject([
    { supported: true },
    { supported: false, reason: "controls only" },
    { supported: false, reason: "missing image" },
  ]);
  expect(await run("tasks")).toEqual(tasks);
  expect(tasks[1]?.supported).toBe(true);
});

it("filters routes, suite labels and registrations together, including the static command", async () => {
  const record = (id: string, execution: "native" | "policy", names: string[]) => ({
    name: id,
    id,
    execution,
    registrationNames: names,
    suites: [id],
    url: "https://example.test/guide",
    scope: "sample",
    preparation: "family" as const,
  });
  const local = {
    ...family,
    integrations: [record("run", "native", []), record("robot", "policy", ["robot-a"])],
    registrationNames: ["robot-a"],
  };
  const grouped = { supported: [local], entries: [] };
  expect(selectCatalog(grouped, { registered: true, execution: "native" }).supported).toEqual([]);
  expect(selectCatalog(grouped, { integration: "other" }).supported).toEqual([]);
  const command = new Command();
  const benchCatalogStatic = vi.fn().mockResolvedValue(grouped);
  const print = vi.fn();
  registerBenchCatalog(
    command,
    async () => ({ benchCatalogStatic }) as unknown as OrbitClient,
    print,
  );
  await command.parseAsync(["catalog", "sample", "--integration", "run", "--static", "--json"], {
    from: "user",
  });
  expect(benchCatalogStatic).toHaveBeenCalledOnce();
  const selection = print.mock.calls[0]?.[1];
  expect(selection.supported[0]).toMatchObject({
    integrations: [local.integrations[0]],
    suites: ["run"],
    registrationNames: [],
  });
  const detail = formatCatalog(selection, true);
  expect(detail).toContain("orbit bench prepare sample --integration run --plan");
  expect(detail).not.toContain("robot-a");
});
