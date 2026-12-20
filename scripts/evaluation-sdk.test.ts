import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";

it.each([
  "test_evaluation_sdk.py",
  "test_scheduling_prediction.py",
  "test_rsi_workspace.py",
  "test_rsi_workspace_timing.py",
  "test_gateway_timing.py",
  "test_harbor_cancel.py",
  "test_harbor_verifier_cache.py",
])("checks the evaluation SDK with %s", (file) => {
  const result = spawnSync("python3", ["-B", join(import.meta.dirname, file)], {
    encoding: "utf8",
    timeout: 30000,
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toMatch(/Ran [1-9]\d* tests/);
});
