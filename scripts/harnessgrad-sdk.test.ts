import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";

it("checks the packaged Python trial executor with explicit CLI doubles", () => {
  const result = spawnSync(
    "python3",
    ["-B", join(import.meta.dirname, "test_harnessgrad_sdk.py")],
    {
      encoding: "utf8",
      timeout: 30000,
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toContain("Ran 16 tests");
});
