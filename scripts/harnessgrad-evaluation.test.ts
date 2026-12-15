import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";

it("checks the HarnessGrad provider with explicit doubles and a local solve shim", () => {
  const result = spawnSync(
    "python3",
    ["-B", join(import.meta.dirname, "test_harnessgrad_evaluation.py")],
    {
      encoding: "utf8",
      timeout: 30000,
    },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toMatch(/Ran [1-9]\d* tests?/);
});
