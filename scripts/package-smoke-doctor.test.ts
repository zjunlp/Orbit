import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";
import { checkPackageDoctor } from "./package-smoke-doctor.ts";

function fixture(failures: string[] = []) {
  const checks = [
    "private state",
    "node",
    "orbit home",
    "orbit data",
    "git",
    "docker",
    "docker permissions",
    "nvidia-smi",
    "codex",
    ...(failures.includes("docker") ? [] : ["docker data"]),
  ].map((name) => ({
    name,
    ok: !failures.includes(name),
    warn:
      !failures.includes(name) &&
      ["orbit data", "docker permissions", "nvidia-smi", "codex"].includes(name),
    detail: "fixture",
  }));
  return { ok: checks.every((check) => check.ok), checks };
}

const missingHome = fixture();
missingHome.checks = missingHome.checks.filter((check) => check.name !== "orbit home");
const unsafe = fixture();
for (const check of unsafe.checks) if (check.name === "private state") check.warn = true;
const noDocker = fixture(["docker"]);
const cases = [
  ["CPU host with warnings", fixture(), 0, true],
  ["no Docker or GPU", noDocker, 1, true],
  ["host driver and Docker disk unavailable", fixture(["nvidia-smi", "docker data"]), 1, true],
  ["missing state disk check", missingHome, 0, false],
  ["unsafe state permissions", unsafe, 0, false],
  ["state disk failure alongside missing Docker", fixture(["orbit home", "docker"]), 1, false],
  ["data disk failure", fixture(["orbit data"]), 1, false],
  ["unrelated failure", fixture(["codex"]), 1, false],
  ["inconsistent summary", { ...noDocker, ok: true }, 0, false],
  ["wrong success exit code", fixture(), 1, false],
  ["wrong failure exit code", noDocker, 0, false],
  ["abnormal exit", noDocker, 2, false],
  ["malformed check", { ...fixture(), checks: [...fixture().checks, { name: "extra" }] }, 0, false],
] as const;

it.each(cases)("checks the npm doctor report: %s", (_, report, status, accepted) => {
  const check = () => checkPackageDoctor(report, status);
  if (accepted) expect(check()).toEqual(report);
  else expect(check).toThrow();
});

it("applies the same doctor checks to pip and uv installations", () => {
  const script = join(import.meta.dirname, "python-package-smoke.py");
  const code = `
import json, runpy, sys
check = runpy.run_path(sys.argv[1])["check_package_doctor"]
for name, report, status, expected in json.loads(sys.argv[2]):
    try:
        check(report, status)
    except AssertionError:
        if expected:
            raise
    else:
        if not expected:
            raise AssertionError(f"accepted {name}")
`;
  execFileSync("python3", ["-I", "-B", "-S", "-c", code, script, JSON.stringify(cases)], {
    stdio: ["ignore", "ignore", "inherit"],
    timeout: 5000,
  });
});
