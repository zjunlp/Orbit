import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { inspectBenchmark, registerBenchInit } from "../src/cli/bench-init.ts";
import { BenchmarkInput } from "../src/contracts/index.ts";
import { shellQuote } from "../src/contracts/naming.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "orbit-inspect-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function harbor(relativePath: string) {
  const directory = join(root, relativePath);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "task.toml"), "invalid TOML [");
}

it("inspects external adapters without starting a client, executing code or writing files", async () => {
  const cli = new Command();
  const client = vi.fn(async () => {
    throw new Error("inspection must stay local");
  });
  const print = vi.fn();
  const adapter = join(root, "adapter.py");
  const sentinel = join(root, "executed");
  writeFileSync(adapter, `#!/bin/sh\ntouch '${sentinel}'\n`, { mode: 0o755 });
  registerBenchInit(cli, client, print);
  await cli.parseAsync(["inspect", root, "--json"], { from: "user" });
  expect(client).not.toHaveBeenCalled();
  expect(existsSync(sentinel)).toBe(false);
  expect(existsSync(join(root, "benchmark.json"))).toBe(false);
  expect(print.mock.calls[0]?.[0]).toBe(true);
  expect(print.mock.calls[0]?.[1]).toMatchObject({
    status: "draft",
    draft: { adapter, path: root },
  });
  const text = print.mock.calls[0]?.[2]();
  expect(text).toMatch(/can execute code/);
  const args = [basename(root), root, "--adapter", adapter, "--create-only"];
  expect(text).toContain(`orbit bench add ${shellQuote(args)}`);
});

it("detects a manifest by name alone and leaves ambiguous roots undecided", () => {
  writeFileSync(join(root, "orbit-bench.yaml"), "not: [yaml");
  expect(inspectBenchmark(root).draft?.adapter).toBe("manifest");
  writeFileSync(join(root, "adapter.py"), "");
  harbor("tasks/suite/task");
  const result = inspectBenchmark(root);
  expect(result).toMatchObject({ status: "ambiguous", draft: null });
  expect(result.matches.map((m) => m.kind)).toEqual(["manifest", "adapter", "harbor"]);
});

it("mirrors Harbor root, tasks/ preference, task boundaries and depth without reading task contents", () => {
  harbor(".");
  expect(inspectBenchmark(root).draft?.adapter).toBe("harbor");
  harbor("tasks/suite/one");
  harbor("tasks/suite/one/nested");
  harbor("tasks/two");
  harbor("tasks/.hidden/three");
  harbor("tasks/0/1/2/3/five");
  const result = inspectBenchmark(root);
  expect(result.matches).toHaveLength(1);
  expect(result.matches[0]?.count).toBe(2);
  expect(result.matches[0]?.paths.sort()).toEqual(["tasks/suite/one", "tasks/two"]);
  expect(BenchmarkInput.parse(result.draft)).toMatchObject({
    path: root,
    adapter: "harbor",
    config: { runtime: "official" },
  });
  expect(result.checklist.join(" ")).toContain("harborPython");
});

it("ignores links and refuses to follow a link as the root", () => {
  symlinkSync(root, join(root, "loop"));
  writeFileSync(join(root, "script"), "");
  symlinkSync(join(root, "script"), join(root, "adapter.py"));
  expect(inspectBenchmark(root)).toMatchObject({ status: "unknown", skippedLinks: 2, draft: null });
  expect(() => inspectBenchmark(join(root, "loop"))).toThrow(/directory/);
  symlinkSync(root, join(root, "tasks"));
  expect(inspectBenchmark(root).draft).toBeNull();
});

it("withholds drafts from partial scans and bounds task examples", () => {
  for (let i = 0; i < 8; i++) harbor(`tasks/t${i}`);
  expect(inspectBenchmark(root, 2)).toMatchObject({ status: "incomplete", draft: null });
  const result = inspectBenchmark(root);
  expect(result.matches[0]?.paths).toHaveLength(5);
  expect(result.matches[0]?.count).toBe(8);
});
