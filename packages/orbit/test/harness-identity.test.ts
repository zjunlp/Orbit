import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { AgentDefinition, Method, Run } from "../src/contracts/index.ts";
import { changedMounts } from "../src/executor/container/launch.ts";
import { methodIdentity } from "../src/harness/identity.ts";
import { pathDigest } from "../src/lib/path-digest.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tree() {
  const root = mkdtempSync(join(tmpdir(), "orbit-identity-"));
  dirs.push(root);
  const dep = join(root, "dep");
  mkdirSync(join(dep, "lib"), { recursive: true });
  writeFileSync(join(dep, "lib", "a.py"), "print(1)\n");
  writeFileSync(join(dep, "run"), "#!/bin/sh\n", { mode: 0o755 });
  symlinkSync("lib/a.py", join(dep, "link"));
  return { root, dep };
}

it("identifies content, not location", () => {
  const { root, dep } = tree();
  const moved = join(root, "elsewhere");
  cpSync(dep, moved, { recursive: true, verbatimSymlinks: true });
  const a = pathDigest(dep);
  expect(a.exact).toBe(true);
  expect(pathDigest(moved)).toEqual(a);
  writeFileSync(join(moved, "lib", "a.py"), "print(2)\n");
  expect(pathDigest(moved).digest).not.toBe(a.digest);
  expect(pathDigest(dep, { maxFiles: 1 })).toMatchObject({ exact: false });
});

const def = AgentDefinition.parse({
  name: "rule-agent",
  install: { kind: "host", binary: "rule-agent", mount: "/opt/rule-agent" },
  auth: { kinds: ["api-key"], secretEnv: { "api-key": "KEY" } },
  command: { run: ["rule-agent", "{instruction}"] },
});

it("changes with the command template or the CLI bytes, not with display fields", () => {
  const { dep } = tree();
  const cli = {
    name: "rule-agent",
    source: join(dep, "run"),
    hostBin: join(dep, "run"),
    target: "/opt/rule-agent/rule-agent",
    pathDirs: ["/opt/rule-agent"],
    version: "unknown",
  };
  const method = Method.parse({ name: "rule", agent: "rule-agent", auth: "p" });
  const base = {
    method,
    definition: def,
    cli,
    authKind: "api-key",
    bundleDigest: null,
    model: null,
  };
  const id = methodIdentity(base);
  expect(id.exact).toBe(true);
  expect(
    methodIdentity({ ...base, definition: { ...def, description: "renamed", verified: true } })
      .digest,
  ).toBe(id.digest);
  const template = {
    ...def,
    command: { ...def.command, run: ["rule-agent", "--fast", "{instruction}"] },
  };
  expect(methodIdentity({ ...base, definition: template }).digest).not.toBe(id.digest);
  writeFileSync(cli.source, "#!/bin/sh\necho changed\n");
  expect(methodIdentity(base).digest).not.toBe(id.digest);
  const installer = AgentDefinition.parse({
    ...def,
    install: { kind: "install", script: "npm i -g x", binary: "x" },
  });
  expect(methodIdentity({ ...base, definition: installer, cli: null })).toMatchObject({
    exact: false,
  });
});

it("pins candidate mounts and refuses a run whose pinned source changed", () => {
  const { dep } = tree();
  const method = Method.parse({
    name: "h1",
    agent: "external",
    candidate: {
      source: dep,
      digest: `sha256:${"0".repeat(64)}`,
      command: ["python", "main.py"],
      mounts: [{ source: dep, target: "/orbit-candidate-runtime/venv" }],
    },
  });
  const id = methodIdentity({ method, authKind: null, bundleDigest: null, model: null });
  const pinned = id.parts["mount:/orbit-candidate-runtime/venv"];
  expect(pinned).toBe(pathDigest(dep).digest);
  const run = Run.parse({
    id: "r",
    spec: {
      image: "x",
      command: ["true"],
      mounts: [{ source: dep, target: "/d", mode: "ro", digest: pinned }],
    },
    state: "queued",
    reason: null,
    exitCode: null,
    node: "n",
    image: null,
    containerId: null,
    lease: null,
    code: null,
    cleanup: "pending",
    note: "",
    createdAt: "2026-12-13T00:00:00Z",
    startedAt: null,
    endedAt: null,
  });
  expect(changedMounts(run)).toEqual([]);
  writeFileSync(join(dep, "lib", "a.py"), "print('replaced in place')\n");
  expect(changedMounts(run)).toEqual(["/d"]);
});
