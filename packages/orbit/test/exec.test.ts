import { expect, it } from "vitest";
import { exec } from "../src/lib/exec.ts";

it.runIf(process.platform !== "win32")(
  "reports a timeout even if the CLI handles TERM and exits zero",
  async () => {
    const args = ["-c", 'trap "exit 0" TERM; echo ready; while :; do sleep 0.05; done'];
    const result = await exec("sh", args, { timeoutMs: 500 });
    expect(result).toMatchObject({ code: 124, stdout: "ready\n" });
    expect(result.stderr).toContain("timed out");
  },
);
