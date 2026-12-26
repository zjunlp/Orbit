// Explicit adapter task-list double isolates registration validation and race behavior; no runs.
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterAll, expect, it, vi } from "vitest";
import { harborAdapter } from "../src/bench/adapters/harbor/index.ts";
import { scaffoldBenchmark } from "../src/bench/adapters/scaffold.ts";
import { BenchmarkLibrary } from "../src/bench/library/index.ts";
import { BenchmarkRegistry } from "../src/bench/library/registry.ts";
import { BenchService } from "../src/bench/service.ts";
import { registerBench } from "../src/cli/bench.ts";
import { formatRegistrationResources } from "../src/cli/bench-format.ts";
import { OrbitClient } from "../src/client/index.ts";
import { BenchmarkInput, BenchRegistrationCheck } from "../src/contracts/index.ts";

const root = mkdtempSync(join(tmpdir(), "orbit-registration-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
function fixture(name: string) {
  const file = join(root, `${name}.json`);
  const registry = new BenchmarkRegistry(file);
  const library = Object.create(BenchmarkLibrary.prototype) as BenchmarkLibrary;
  Object.assign(library, { registry, listings: new Map() });
  const service = Object.create(BenchService.prototype) as BenchService;
  Object.assign(service, { library });
  const listing = vi.spyOn(service.library, "infoOf").mockResolvedValue({
    tasks: [
      { id: "suite:a", title: "a", supported: true, reason: null, tags: {} },
      { id: "suite:b", title: "b", supported: false, reason: "missing tool", tags: {} },
    ],
    metrics: [],
  });
  const input = { name, adapter: "manifest", path: root };
  return { service, registry, listing, input, file };
}
it("requires a runtime for new Harbor registrations without reinterpreting saved ones", async () => {
  const { service, registry, input } = fixture("runtime");
  const setup = { ...input, adapter: "harbor" };
  await expect(service.library.register(setup)).rejects.toThrow("harborPython");
  registry.put(setup);
  await expect(service.library.checkRegistration(setup)).rejects.toThrow("harborPython");
  await expect(
    service.library.register({
      ...setup,
      config: { runtime: "orbit", harborPython: "/fixture/python" },
    }),
  ).rejects.toThrow("retired");
  expect(service.library.benchmark(setup.name).config).toEqual({});
  const updated = await service.library.register({
    ...setup,
    config: { harborPython: "/fixture/python" },
  });
  expect(updated.config.runtime).toBe("official");
  await expect(service.library.register(setup)).rejects.toThrow("harborPython");
  expect(service.library.benchmark(setup.name).config.runtime).toBe("official");
});

it("preserves the original registration when Harbor finds no tasks and permits retry", async () => {
  const { service, registry, listing, input, file } = fixture("harbor-empty");
  // Exercise real Harbor discovery in process without launching a Trial or its interpreter.
  listing.mockImplementation(async (benchmark) => ({
    tasks: harborAdapter.tasks({ protocol: 1, op: "tasks", benchmark }),
    metrics: [],
  }));
  const path = mkdtempSync(join(root, "harbor-"));
  const tasks = join(path, "tasks");
  mkdirSync(tasks);
  // Harbor prefers tasks/ to the checkout root, even when that directory is empty.
  writeFileSync(join(path, "task.toml"), "[");
  const setup = { ...input, path, adapter: "harbor", config: { harborPython: "/fixture/python" } };
  await expect(service.library.register(setup, { createOnly: true })).rejects.toThrow(/task\.toml/);
  expect(registry.list()).toEqual([]);
  const original = registry.put(input);
  const before = readFileSync(file, "utf8");
  await expect(service.library.checkRegistration(setup)).rejects.toThrow(/task\.toml/);
  await expect(service.library.register(setup)).rejects.toThrow(/task\.toml/);
  expect(readFileSync(file, "utf8")).toBe(before);
  expect(service.library.benchmark(input.name)).toEqual(original);
  expect(readdirSync(tasks)).toEqual([]);
  expect(readFileSync(join(path, "task.toml"), "utf8")).toBe("[");

  // A discovered task can still be listed with an unsupported reason.
  const task = join(tasks, "suite", "one");
  mkdirSync(task, { recursive: true });
  writeFileSync(join(task, "task.toml"), "[");
  const checked = await service.library.checkRegistration(setup);
  expect(checked.coverage).toMatchObject({ total: 1, supported: 0 });
  const single = await service.library.checkRegistration({ ...setup, path: task });
  expect(single.coverage.total).toBe(1);
  expect((await service.library.register(setup)).path).toBe(path);
});

it("checks once, returns normalized summary and leaves registration unchanged", async () => {
  const { service, registry, listing, input } = fixture("preview");
  const result = BenchRegistrationCheck.parse(await service.library.checkRegistration(input));
  expect(result).toMatchObject({
    definition: { config: {}, env: {}, passEnv: [] },
    existing: false,
    coverage: {
      total: 2,
      supported: 1,
      reasons: [{ reason: "missing tool", tasks: 1, suites: ["suite"] }],
    },
  });
  expect(listing).toHaveBeenCalledTimes(1);
  expect(registry.list()).toEqual([]);
  await service.library.register(input);
  const before = registry.list();
  expect((await service.library.checkRegistration(input)).existing).toBe(true);
  expect(registry.list()).toEqual(before);
  const resources = join(root, "bad-resources.json");
  writeFileSync(resources, JSON.stringify({ version: 1, tasks: { unknown: { cpus: 1 } } }));
  await expect(service.library.checkRegistration({ ...input, resources })).rejects.toThrow();
  listing.mockRejectedValueOnce(new Error("adapter failed"));
  await expect(service.library.checkRegistration(input)).rejects.toThrow("adapter failed");
  expect(registry.list()).toEqual(before);
});
it("create-only rejects existing names before adapter execution and rejects an await race", async () => {
  const { service, registry, listing, input, file } = fixture("race");
  registry.put({ ...input, config: { original: "yes" } });
  const before = readFileSync(file, "utf8");
  await expect(service.library.register(input, { createOnly: true })).rejects.toThrow(
    "already registered",
  );
  expect(listing).not.toHaveBeenCalled();
  expect(readFileSync(file, "utf8")).toBe(before);
  registry.remove(input.name);
  const info = { tasks: [], metrics: [] };
  listing.mockImplementationOnce(async () => {
    registry.put({ ...input, config: { racer: "wins" } });
    return info;
  });
  await expect(service.library.register(input, { createOnly: true })).rejects.toThrow(
    "already registered",
  );
  expect(registry.get(input.name)?.config).toEqual({ racer: "wins" });
  await service.library.register({ ...input, config: { replacement: "yes" } });
  expect(registry.get(input.name)?.config).toEqual({ replacement: "yes" });
});
it("bench add --create-only protects the original setup and ordinary add can still replace it", async () => {
  const { service, registry, listing, file } = fixture("harbor-demo");
  const client = new OrbitClient({ url: "http://unused", token: "test", pid: 0 });
  vi.spyOn(client, "benchmarkPut").mockImplementation((input, options) =>
    service.library.register(input, options),
  );
  const add = async (python: string, ...flags: string[]) => {
    const program = new Command();
    registerBench(program, async () => client, vi.fn());
    await program.parseAsync(
      [
        "bench",
        "add",
        "harbor-demo",
        root,
        "--adapter",
        "harbor",
        "-c",
        `harborPython=${python}`,
        ...flags,
      ],
      { from: "user" },
    );
  };
  await add("/original/python", "--create-only");
  const original = readFileSync(file, "utf8");
  await expect(add("/other/python", "--create-only")).rejects.toThrow("already registered");
  expect(readFileSync(file, "utf8")).toBe(original);
  expect(listing).toHaveBeenCalledTimes(1);
  await add("/other/python");
  expect(registry.get("harbor-demo")?.config.harborPython).toBe("/other/python");
});

it("CLI --check prints JSON preview and create-only forwards protection without implicit preview", async () => {
  const f = fixture("cli");
  const result = await f.service.library.checkRegistration(f.input);
  const file = join(root, "definition.json");
  writeFileSync(file, JSON.stringify(f.input));
  const client = new OrbitClient({ url: "http://unused", token: "test", pid: 0 });
  const check = vi.spyOn(client, "benchmarkCheck").mockResolvedValue(result);
  const put = vi
    .spyOn(client, "benchmarkPut")
    .mockResolvedValue({ ...result.definition, createdAt: "", updatedAt: "" });
  const print = vi.fn();
  const run = async (flags: string[]) => {
    const p = new Command();
    registerBench(p, async () => client, print);
    await p.parseAsync(["bench", "add-file", file, ...flags], { from: "user" });
  };
  await run(["--check", "--json"]);
  expect(check).toHaveBeenCalledTimes(1);
  expect(put).not.toHaveBeenCalled();
  expect(print.mock.calls[0]?.slice(0, 2)).toEqual([true, result]);
  expect(print.mock.calls[0]?.[2]()).toContain("No registration or runs created");
  await run(["--create-only"]);
  expect(put).toHaveBeenLastCalledWith(expect.objectContaining({ name: "cli" }), {
    createOnly: true,
  });
  await expect(run(["--check", "--create-only"])).rejects.toThrow("cannot be combined");
  writeFileSync(file, " ".repeat(1024 * 1024 + 1));
  await expect(run(["--check"])).rejects.toThrow("exceeds");
  expect(check).toHaveBeenCalledTimes(1);
});

it("reads ~/ benchmark definitions from the CLI home and keeps their contents unchanged", async () => {
  const { input } = fixture("home-path");
  const home = mkdtempSync(join(root, "home-"));
  const definition = { ...input, config: { path: "~/as-written" } };
  writeFileSync(join(home, "definition.json"), JSON.stringify(definition));
  const client = new OrbitClient({ url: "http://unused", token: "test", pid: 0 });
  const put = vi.spyOn(client, "benchmarkPut").mockImplementation(async (value) => ({
    ...BenchmarkInput.parse(value),
    createdAt: "",
    updatedAt: "",
  }));
  const program = new Command();
  registerBench(program, async () => client, vi.fn());
  vi.stubEnv("HOME", home);
  try {
    await program.parseAsync(["bench", "add-file", "~/definition.json", "--create-only"], {
      from: "user",
    });
    expect(put).toHaveBeenCalledWith(expect.objectContaining(definition), { createOnly: true });
  } finally {
    vi.unstubAllEnvs();
  }
});

it("uses the CLI home for local policy, taxonomy and sample plan files", async () => {
  const home = mkdtempSync(join(root, "policy-home-"));
  writeFileSync(join(home, "invalid.json"), "{");
  const client = new OrbitClient({ url: "http://unused", token: "test", pid: 0 });
  vi.stubEnv("HOME", home);
  try {
    for (const args of [
      ["policy", "add"],
      ["bench", "label", "fixture", "--taxonomy-file"],
      ["bench", "calibrate", "fixture", "--policy", "policy", "--sample-plan"],
    ]) {
      const program = new Command();
      registerBench(program, async () => client, vi.fn());
      await expect(
        program.parseAsync([...args, "~/invalid.json"], { from: "user" }),
      ).rejects.toThrow(SyntaxError);
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each(["adapter", "manifest"] as const)(
  "generated %s instructions register once and preserve an existing setup",
  async (template) => {
    const f = fixture(`generated-${template}`);
    const created = await scaffoldBenchmark(
      { home: join(root, "home"), data: join(root, "data") },
      { name: f.input.name, directory: join(root, `${template} with ' quotes`), template },
    );
    const client = new OrbitClient({ url: "http://unused", token: "test", pid: 0 });
    vi.spyOn(client, "benchmarkPut").mockImplementation((input, options) =>
      f.service.library.register(input, options),
    );
    const run = async (command: string) => {
      const words = execFileSync("/bin/sh", ["-c", `set -- ${command}\nprintf '%s\\0' "$@"`], {
        encoding: "utf8",
      })
        .split("\0")
        .slice(0, -1);
      expect(words.shift()).toBe("orbit");
      const program = new Command().exitOverride();
      registerBench(program, async () => client, vi.fn());
      await program.parseAsync(words, { from: "user" });
    };
    await run(created.nextSteps[0] as string);
    expect(f.registry.get(f.input.name)?.path).toBe(created.directory);
    f.registry.put({
      ...BenchmarkInput.parse(created.definition),
      config: { retained: "original settings" },
    });
    const before = readFileSync(f.file, "utf8");
    await expect(run(created.nextSteps[0] as string)).rejects.toThrow("already registered");
    expect(readFileSync(f.file, "utf8")).toBe(before);
    const readme = readFileSync(join(created.directory, "README.md"), "utf8");
    for (const command of created.nextSteps) expect(readme).toContain(command);
    vi.spyOn(client, "benchInit").mockResolvedValue(created);
    const print = vi.fn();
    const program = new Command().exitOverride();
    registerBench(program, async () => client, print);
    await program.parseAsync(["bench", "init", f.input.name, created.directory], { from: "user" });
    const printed = print.mock.calls[0]?.[2]() as string;
    const readmeScript = readme.match(/```sh\n([\s\S]*?)\n```/)?.[1];
    expect(readmeScript).toBeDefined();
    for (const script of [readmeScript, printed.slice(printed.indexOf("orbit bench add-file "))]) {
      // Explicit failing CLI double: copying the whole recipe must stop before calibration.
      const result = spawnSync("/bin/sh", [], {
        input: `orbit() { printf '%s\\n' "$2"; if [ "$4" = "--create-only" ]; then return 23; fi; }\n${script}\n`,
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(23);
      expect(result.stdout).toBe("add-file\n");
    }
  },
);

it("diagnoses malformed resources before task discovery and preserves the previous setup", async () => {
  const { service, registry, listing, input, file } = fixture("invalid-resources");
  const original = registry.put(input);
  const before = readFileSync(file);
  const target = join(root, "selected.json");
  const resources = join(root, "selected-alias.json");
  symlinkSync(target, resources);
  const updated = { ...input, resources };
  writeFileSync(target, "PRIVATE_FIXTURE_NOT_JSON");
  const error = await service.library.checkRegistration(updated).catch((e: Error) => e);
  expect(error).toBeInstanceOf(Error);
  expect(String(error)).toContain("invalid JSON");
  expect(String(error)).not.toContain("PRIVATE");
  writeFileSync(target, JSON.stringify({ version: 1, default: { cpus: -1 } }));
  await expect(service.library.register(updated)).rejects.toThrow("default.cpus");
  expect(listing).not.toHaveBeenCalled();
  expect(readFileSync(file)).toEqual(before);
  expect(new BenchmarkRegistry(file).get(input.name)).toEqual(original);

  writeFileSync(target, JSON.stringify({ version: 1, default: { cpus: 2 } }));
  await service.library.register(updated);
  expect(listing).toHaveBeenCalledTimes(1);
  expect(new BenchmarkRegistry(file).get(input.name)?.resources).toBe(resources);
});

it("validates the current task overrides after the adapter finishes", async () => {
  const { service, registry, listing, input } = fixture("edited-resources");
  const resources = join(root, "edited.json");
  writeFileSync(resources, JSON.stringify({ version: 1 }));
  listing.mockImplementationOnce(async () => {
    writeFileSync(
      `${resources}.next`,
      JSON.stringify({ version: 1, tasks: { unknown: { cpus: 1 } } }),
    );
    renameSync(`${resources}.next`, resources);
    return {
      tasks: [{ id: "one", title: null, supported: true, reason: null, tags: {} }],
      metrics: [],
    };
  });
  await expect(service.library.register({ ...input, resources })).rejects.toThrow(
    "unknown tasks: unknown",
  );
  expect(registry.list()).toEqual([]);
});

it("rejects a resources pipe without waiting for a writer", () => {
  const file = join(root, "resources-pipe");
  execFileSync("mkfifo", [file]);
  // Keep a blocking-open regression out of the test worker.
  const module = new URL("../src/bench/library/resources.ts", import.meta.url).href;
  const code = `
    import { loadResources } from ${JSON.stringify(module)};
    try {
      loadResources(process.argv[1]);
      process.exitCode = 1;
    } catch (error) {
      if (!error.message.includes("regular JSON file")) throw error;
    }`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", code, file], {
    encoding: "utf8",
    timeout: 5000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
});

it("returns the validated resource file in read-only previews and preserves legacy unknown coverage", async () => {
  const f = fixture("resource-preview");
  const resources = join(root, "preview-resources.json");
  const resourceFile = {
    version: 1,
    default: { cpus: 1, memGB: 1, gpus: 0, timeoutMin: 2 },
    tasks: { "suite:a": { gpus: 1, gpuReservationGB: 4, evidence: "Explicit fixture only" } },
  };
  writeFileSync(resources, JSON.stringify(resourceFile));
  const input = { ...f.input, resources };
  const preview = BenchRegistrationCheck.parse(await f.service.library.checkRegistration(input));
  expect(preview.resourceFile).toEqual(resourceFile);
  expect(f.registry.list()).toEqual([]);
  expect(readFileSync(resources, "utf8")).toBe(JSON.stringify(resourceFile));
  expect((await f.service.library.checkRegistration(f.input)).resourceFile).toBeNull();
  const { resourceFile: _file, ...legacy } = preview;
  expect(BenchRegistrationCheck.parse(legacy).resourceFile).toBeUndefined();
  writeFileSync(resources, JSON.stringify({ ...resourceFile, default: { gpus: 1 } }));
  expect((await f.service.library.checkRegistration(input)).resourceFile?.default).toEqual({
    gpus: 1,
  });
  expect(preview.resourceFile?.default.gpus).toBe(0);
  expect(f.registry.list()).toEqual([]);
});

it("prints resource defaults and task override counts without claiming final requests", () => {
  const text = formatRegistrationResources({
    version: 1,
    default: { cpus: 1, gpus: 0 },
    tasks: { a: { gpus: 1, gpuReservationGB: 2 } },
  });
  expect(text).toContain("gpus=0");
  expect(text).toContain("1 task-specific");
  expect(text).toContain("Task entries override file defaults; file values override the adapter");
  expect(text).toContain("Solve only");
  expect(formatRegistrationResources(null)).toContain("No resource file");
  expect(formatRegistrationResources(undefined)).toContain("not returned by this daemon");
});
