// The SDK moves the files. Orbit's own contracts and identity checks validate the new submission.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { type PlanningDeps, resolveRevisions } from "../src/bench/planning.ts";
import { BenchJobSubmission, Method, type MethodIdentity } from "../src/contracts/index.ts";
import { methodIdentity } from "../src/harness/identity.ts";
import { bundleDigest } from "../src/harness/revision.ts";
import { inspectCandidate } from "../src/lib/candidate.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "orbit-portable-"));
  roots.push(root);
  const src = join(root, "input");
  mkdirSync(src);
  const sdk = (body: string, data: unknown = {}) => {
    writeFileSync(join(root, "result.json"), JSON.stringify(data));
    const result = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        `
import json
from pathlib import Path
from unittest import TestCase
from orbit_evals import save_harness, load_harness
t = TestCase()
result = json.loads(Path("result.json").read_text())
${body}
`,
      ],
      {
        cwd: root,
        env: { ...process.env, PYTHONPATH: join(import.meta.dirname, "../assets/python") },
        timeout: 10_000,
        encoding: "utf8",
      },
    );
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  };
  return { root, src, sdk };
}

function evaluation(method: Method, identity: MethodIdentity) {
  return {
    job: { id: "job", spec: { methods: [method] }, revisions: { [method.name]: { identity } } },
    context: { ignored: "unrelated context" },
  };
}

it("relocates a candidate after the framework is gone and pins remapped dependencies", async () => {
  const { root, src, sdk } = fixture();
  const dep = join(root, "dep");
  const target = "/orbit-candidate-runtime/dep";
  writeFileSync(dep, "v1");
  writeFileSync(join(src, "solve"), "echo ok", { mode: 0o755 });
  const method = Method.parse({
    name: "h1",
    agent: "external",
    candidate: {
      source: src,
      digest: inspectCandidate(src),
      command: ["/orbit-candidate/solve"],
      passEnv: ["DUMMY_CREDENTIAL"],
      mounts: [{ source: dep, target }],
    },
  });
  const identity = methodIdentity({ method, authKind: null, model: null, bundleDigest: null });
  sdk('save_harness(result, "stored")', evaluation(method, identity));
  renameSync(src, join(root, "retired"));
  renameSync(join(root, "stored"), join(root, "moved"));
  renameSync(dep, join(root, "new"));
  const loaded = JSON.parse(
    sdk(`print(json.dumps(load_harness("moved", name="h0", mounts={"${target}": "new"})))`),
  );
  const job = BenchJobSubmission.parse({ ...loaded, benchmark: "fixture" });
  const candidate = job.methods[0]?.candidate;
  expect(candidate?.source).toBe(join(root, "moved", "source"));
  expect(inspectCandidate(candidate?.source ?? "")).toBe(method.candidate?.digest);
  expect(candidate?.mounts?.[0]?.source).toBe(join(root, "new"));
  expect(candidate?.passEnv).toEqual(["DUMMY_CREDENTIAL"]);
  expect(job.expectedIdentities).toEqual({ h0: identity.digest });
  const validate = () => resolveRevisions({} as PlanningDeps, job, job);
  await expect(validate()).resolves.toMatchObject({ h0: { identity } });
  writeFileSync(join(root, "new"), "changed");
  await expect(validate()).rejects.toThrow(/expected identity/);
  chmodSync(join(root, "moved", "source", "solve"), 0o644);
  sdk('with t.assertRaisesRegex(ValueError, "source changed"): load_harness("moved")');
  chmodSync(join(root, "moved", "source", "solve"), 0o755);
  writeFileSync(join(root, "moved", "source", "solve"), "changed");
  sdk('with t.assertRaisesRegex(ValueError, "source changed"): load_harness("moved")');
});

it("keeps the registered CLI, bundle digest and pin without copying the profile or result", () => {
  const { root, src, sdk } = fixture();
  mkdirSync(join(src, "skills"));
  const file = join(src, "skills", "SKILL.md");
  writeFileSync(file, "edited skill");
  writeFileSync(join(src, "skills.txt"), "prefix ordering");
  const method = Method.parse({
    name: "m",
    agent: "codex",
    auth: "local",
    model: "model-a",
    bundle: src,
  });
  const identity = methodIdentity({
    method,
    authKind: "api-key",
    model: "model-a",
    bundleDigest: bundleDigest(src),
  });
  sdk('save_harness(result, "stored", method="m")', evaluation(method, identity));
  renameSync(src, join(root, "retired"));
  const manifest = readFileSync(join(root, "stored", "harness.json"), "utf8");
  expect(manifest).not.toContain("unrelated context");
  expect(manifest).not.toContain(src);
  const loaded = JSON.parse(sdk('print(json.dumps(load_harness("stored", auth="elsewhere")))'));
  const job = BenchJobSubmission.parse({ ...loaded, benchmark: "fixture" });
  expect(job.expectedIdentities).toEqual({ m: identity.digest });
  expect(job.methods[0]).toMatchObject({
    ...method,
    auth: "elsewhere",
    bundle: join(root, "stored", "bundle"),
  });
  expect(bundleDigest(job.methods[0]?.bundle ?? "")).toBe(identity.parts.bundle);
  chmodSync(join(root, "stored", "bundle", "skills", "SKILL.md"), 0o755);
  sdk('with t.assertRaisesRegex(ValueError, "bundle changed"): load_harness("stored")');
});

it("refuses inexact, ambiguous or changed methods and never reuses a destination", () => {
  const { src, sdk } = fixture();
  writeFileSync(join(src, "prompt"), "v0");
  const method = Method.parse({ name: "m", agent: "codex", auth: "local", bundle: src });
  const identity = methodIdentity({
    method,
    authKind: "api-key",
    model: null,
    bundleDigest: bundleDigest(src),
  });
  sdk(
    `
methods = result["job"]["spec"]["methods"]
methods.append(dict(methods[0],name="other"))
with t.assertRaises(ValueError): save_harness(result,"saved")
save_harness(result,"saved",method="m")
with t.assertRaises(FileExistsError): save_harness(result,"saved",method="m")
with t.assertRaises(ValueError): load_harness("saved",mounts={"unknown":"any"})
identity = result["job"]["revisions"]["m"]["identity"]
identity["exact"] = False
with t.assertRaises(ValueError): save_harness(result,"other",method="m")
identity["exact"] = True
Path("input/prompt").write_text("v1")
with t.assertRaises(ValueError): save_harness(result,"other",method="m")
t.assertFalse(Path("other").exists())
`,
    evaluation(method, identity),
  );
});

it("supports a CLI without a bundle and accepts only an auth profile reference", () => {
  const { sdk } = fixture();
  const method = Method.parse({ name: "m", agent: "custom-cli", auth: "local" });
  const identity = methodIdentity({ method, authKind: "api-key", model: null, bundleDigest: null });
  sdk(
    `
save_harness(result, "saved")
t.assertEqual(load_harness("saved")["methods"], result["job"]["spec"]["methods"])
with t.assertRaises(ValueError): load_harness("saved", auth={"key": "invalid"})
result["job"]["spec"]["methods"][0]["auth"] = {"key": "invalid"}
with t.assertRaises(ValueError): save_harness(result, "other")
t.assertFalse(Path("other").exists())
`,
    evaluation(method, identity),
  );
});

it("rejects credential files or literal credential settings in a source candidate", () => {
  const { src, sdk } = fixture();
  writeFileSync(join(src, ".env"), "config");
  const method = Method.parse({
    name: "h1",
    agent: "external",
    candidate: { source: src, digest: inspectCandidate(src), command: ["run"] },
  });
  const identity = methodIdentity({ method, authKind: null, model: null, bundleDigest: null });
  sdk(
    `
with t.assertRaisesRegex(ValueError, "credential files"): save_harness(result, "saved")
t.assertFalse(Path("saved").exists())
candidate = result["job"]["spec"]["methods"][0]["candidate"]
candidate["env"] = {"EXAMPLE_TOKEN": "invalid"}
with t.assertRaisesRegex(ValueError, "passEnv"): save_harness(result, "saved")
t.assertFalse(Path("saved").exists())
`,
    evaluation(method, identity),
  );
});
