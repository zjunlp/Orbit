// Real Docker checks confined to a task-owned CPU Run and temporary directories.
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OrbitClient } from "../src/client/index.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { isTerminal, type Run } from "../src/contracts/index.ts";
import { type StartedDaemon, startDaemon } from "../src/daemon/server.ts";
import {
  containersWithLabel,
  emptyDirAsRoot,
  imageExists,
  inspectContainer,
} from "../src/executor/docker.ts";
import { LABEL_HOME } from "../src/executor/layout.ts";

const image = process.env.ORBIT_PERMISSION_IMAGE ?? "python:3.12-slim";
let root: string;
let daemon: StartedDaemon;
let client: OrbitClient;
let runId: string | undefined;
async function ended(id: string): Promise<Run> {
  const deadline = Date.now() + 40_000;
  for (;;) {
    const run = await client.get(id);
    if (isTerminal(run.state) && run.cleanup === "done") return run;
    if (Date.now() >= deadline)
      throw new Error(`Cleanup unconfirmed: ${id} ${run.state}/${run.cleanup}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

describe.runIf(process.env.ORBIT_PERMISSION_E2E === "1")(
  "real Docker permission diagnostics",
  () => {
    beforeAll(async () => {
      expect(await imageExists(image), "prepare the cached image before this bounded check").toBe(
        true,
      );
      root = mkdtempSync(join(tmpdir(), "orbit-permission-real-"));
      daemon = await startDaemon(orbitPaths({ ORBIT_HOME: join(root, "home") }), {
        port: 0,
        tickMs: 100,
      });
      client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
    });
    afterAll(async () => {
      let cleaned = false;
      try {
        if (runId) {
          if (!isTerminal((await client.get(runId)).state)) await client.cancel(runId);
          const run = await ended(runId);
          expect(run.lease?.state).toBe("released");
          if (run.containerId) expect(await inspectContainer(run.containerId)).toBeNull();
        }
        cleaned = true;
      } finally {
        await daemon?.stop();
        if (root && cleaned) rmSync(root, { recursive: true, force: true });
      }
    }, 60_000);

    it("reads the actual Docker mode without creating Runs and validates output/metrics through a normal Run", async () => {
      const report = await client.doctor();
      const check = report.checks.find((c) => c.name === "docker permissions");
      expect(check?.ok).toBe(true);
      expect(check?.detail).not.toContain("not checked");
      expect(await client.list()).toEqual([]);
      const spec = {
        image,
        network: false,
        name: "Output permission fixture",
        resources: { gpus: 0, cpus: 1, memGB: 0.25 },
        timeoutMin: 1,
        command: [
          "python3",
          "-c",
          "import os,json; from pathlib import Path; (Path(os.environ['ORBIT_OUTPUT'])/'write-check.txt').write_text('ok\\n'); Path(os.environ['ORBIT_METRICS']).write_text(json.dumps({'step':0,'write_check':1})+'\\n'); print('OUTPUT_WRITE_OK')",
        ],
      };
      const preflight = await client.check(spec);
      expect(preflight.ok).toBe(true);
      expect(preflight.checks.find((c) => c.name.startsWith("docker permissions ("))?.detail).toBe(
        check?.detail,
      );
      expect(await client.list()).toEqual([]);
      runId = (await client.submit(spec)).id;
      const run = await ended(runId);
      expect(run).toMatchObject({
        state: "succeeded",
        cleanup: "done",
        lease: { state: "released" },
      });
      expect((await client.logs(runId, 0)).text).toContain("OUTPUT_WRITE_OK");
      expect(
        (await client.artifacts(runId)).files.some((file) => file.path === "write-check.txt"),
      ).toBe(true);
      expect(await client.metrics(runId)).toMatchObject({
        summary: { write_check: 1 },
        invalidLines: 0,
      });
      if (run.containerId) expect(await inspectContainer(run.containerId)).toBeNull();
      const id = runId;
      const dir = daemon.runs.dirs(id).root;
      const locked = join(dir, "locked");
      mkdirSync(locked);
      writeFileSync(join(locked, "artifact"), "sample");
      chmodSync(locked, 0o500);
      try {
        const result = await client.deleteRuns([id]);
        runId = undefined;
        expect(result).toEqual({ deleted: [id], leftovers: [] });
        expect(existsSync(dir)).toBe(false);
      } finally {
        if (existsSync(locked)) chmodSync(locked, 0o700);
      }
    }, 70_000);

    it("never creates a missing cleanup source or follows a link outside a quoted bind path", async () => {
      const owner = randomUUID();
      const path = join(root, 'cleanup, "sample":one');
      expect(await emptyDirAsRoot(path, image, owner)).toBe(false);
      expect(existsSync(path)).toBe(false);
      mkdirSync(path);
      const outside = join(root, "keep");
      writeFileSync(outside, "unrelated");
      symlinkSync(outside, join(path, "link"));
      writeFileSync(join(path, "artifact"), "sample");
      expect(await emptyDirAsRoot(path, image, owner)).toBe(true);
      expect(readdirSync(path)).toEqual([]);
      expect(readFileSync(outside, "utf8")).toBe("unrelated");
      expect(await containersWithLabel(LABEL_HOME, owner)).toEqual([]);
    }, 45_000);
  },
);
