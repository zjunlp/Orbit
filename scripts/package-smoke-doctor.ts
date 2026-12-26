import assert from "node:assert/strict";
import { DoctorReport } from "../packages/orbit/src/contracts/resources.ts";

/** Docker and NVIDIA availability depend on the host. Orbit's own checks must pass. */
export function checkPackageDoctor(value: unknown, status: number | null): DoctorReport {
  const report = DoctorReport.parse(value);
  const required = new Set([
    "private state",
    "node",
    "orbit home",
    "orbit data",
    "git",
    "docker",
    "docker permissions",
    "nvidia-smi",
  ]);
  for (const { name, ok, warn } of report.checks) {
    required.delete(name);
    if (!ok && !["docker", "docker data", "nvidia-smi"].includes(name))
      throw new Error(`doctor failed: ${name}`);
    if (name === "private state" && warn) throw new Error("doctor reported unsafe private state");
  }
  if (required.size) throw new Error(`doctor omitted ${[...required].join(", ")}`);
  assert.equal(
    report.ok,
    report.checks.every((c) => c.ok),
    "inconsistent doctor result",
  );
  assert.equal(status, report.ok ? 0 : 1, "unexpected doctor exit code");
  return report;
}
