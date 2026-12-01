// Opt-in real Docker, one private Orbit environment, synthetic log/secret, no Agent or model calls.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { OrbitClient } from "../src/client/index.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { isTerminal, type Run } from "../src/contracts/index.ts";
import { type StartedDaemon, startDaemon } from "../src/daemon/server.ts";
import * as docker from "../src/executor/docker.ts";

const image = process.env.ORBIT_WARM_IMAGE ?? "python:3.12-slim";
const secretName = "ORBIT_WARM_LOG_FIXTURE_SECRET";
const secret = "fixture-log-secret-not-a-real-credential";
const finalLine = "FINAL_FAILURE: synthetic diagnostic, exit 7\n";
const body = `${"p".repeat(65530)}${secret}\n${"progress 中文🙂\n".repeat(2000)}${finalLine}`;
let root: string;
let daemon: StartedDaemon;
let client: OrbitClient;

async function finish(runId: string): Promise<Run> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const run = await client.get(runId);
    if (isTerminal(run.state) && run.cleanup === "done") return run;
    if (Date.now() >= deadline)
      throw new Error(`cleanup not confirmed: ${runId} ${run.state} ${run.cleanup}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

describe.runIf(process.env.ORBIT_E2E === "1")("real warm step log windows", () => {
  beforeAll(async () => {
    expect(
      await docker.imageExists(image),
      "prepare the local image before this bounded check",
    ).toBe(true);
    vi.stubEnv(secretName, secret);
    root = mkdtempSync(join(tmpdir(), "orbit-warm-log-real-"));
    daemon = await startDaemon(orbitPaths({ ORBIT_HOME: join(root, "home") }), {
      port: 0,
      tickMs: 100,
    });
    client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
  });
  afterAll(async () => {
    let cleaned = false;
    try {
      if (client) {
        for (const run of await client.list({ limit: 10 })) {
          if (!isTerminal(run.state)) await client.cancel(run.id);
          const ended = await finish(run.id);
          if (ended.lease) expect(ended.lease.state).toBe("released");
        }
      }
      cleaned = true;
    } finally {
      await daemon?.stop();
      vi.unstubAllEnvs();
      if (root && cleaned) rmSync(root, { recursive: true, force: true });
    }
  }, 45_000);

  it("reads a failed command's final diagnostic and continuous redacted pages before releasing its lease", async () => {
    const run = await client.submit({
      name: "Warm log window fixture",
      image,
      network: false,
      passEnv: [secretName],
      resources: { cpus: 1, memGB: 1, gpus: 0 },
      timeoutMin: 2,
      warm: { idleTimeoutMin: 1 },
      tags: { "development-check": "warm-log-window" },
      command: [
        "python3",
        "-c",
        [
          "import os, sys",
          `text = 'p' * 65530 + os.environ['${secretName}'] + '\\n' + 'progress 中文🙂\\n' * 2000`,
          "sys.stdout.write(text)",
          "sys.stdout.flush()",
          `sys.stderr.write(${JSON.stringify(finalLine)})`,
          "sys.stderr.flush()",
          "sys.exit(7)",
        ].join("\n"),
      ],
    });
    let ready = run;
    await expect
      .poll(
        async () => {
          ready = await client.warm(run.id);
          return ready.warm?.steps[0]?.state;
        },
        { timeout: 30_000, interval: 200 },
      )
      .toBe("failed");
    expect(ready).toMatchObject({ state: "running", warm: { steps: [{ exitCode: 7 }] } });
    const container = ready.containerId;
    expect(container).toBeTruthy();
    const head = await client.warmLog(run.id, "initial");
    expect(head).toMatchObject({
      offset: 0,
      next: 65536,
      size: Buffer.byteLength(body),
      truncated: true,
      eof: false,
    });
    expect(head.text).not.toContain("FINAL_FAILURE");
    expect(head.text).not.toContain(secret);
    const tail = await client.warmLog(run.id, "initial", { offset: -2048, limit: 2048 });
    expect(tail.text).toContain(finalLine);
    expect(tail).toMatchObject({ next: Buffer.byteLength(body), eof: true, truncated: true });
    let offset = 0;
    let combined = "";
    let pages = 0;
    for (; pages < 10; pages++) {
      const chunk = await client.warmLog(run.id, "initial", { offset, limit: 32771 });
      expect(chunk.offset).toBe(offset);
      expect(chunk.next).toBeGreaterThan(offset);
      expect(chunk.text).not.toContain("�");
      combined += chunk.text;
      offset = chunk.next;
      if (chunk.eof) break;
    }
    expect(offset).toBe(Buffer.byteLength(body));
    expect(combined).toBe(body.replaceAll(secret, "[redacted]"));
    expect(pages).toBeLessThan(10);
    expect((await client.warm(run.id)).containerId).toBe(container);
    await client.closeWarm(run.id);
    expect(await finish(run.id)).toMatchObject({ cleanup: "done", lease: { state: "released" } });
    expect(await docker.inspectContainer(container as string)).toBeNull();
    expect(
      (await client.warmLog(run.id, "initial", { offset: -2048, limit: 2048 })).text,
    ).toContain(finalLine);
    expect(await client.list({ limit: 10 })).toHaveLength(1);
  }, 60_000);
});
