// Opt-in real Docker checks; all containers and files belong to one disposable Orbit home.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OrbitClient } from "../src/client/index.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { isTerminal, type Run } from "../src/contracts/index.ts";
import { type StartedDaemon, startDaemon } from "../src/daemon/server.ts";
import * as docker from "../src/executor/docker.ts";
import { inspectBundle } from "../src/lib/bundle.ts";

const image = process.env.ORBIT_WARM_IMAGE ?? "python:3.12-slim";
let root: string;
let daemon: StartedDaemon;
let client: OrbitClient;

async function waitStep(id: string, index: number, state = "succeeded"): Promise<Run> {
  let run = await client.warm(id);
  await expect
    .poll(
      async () => {
        run = await client.warm(id);
        return run.warm?.steps[index]?.state;
      },
      { timeout: 30_000, interval: 200 },
    )
    .toBe(state);
  return run;
}

async function finish(id: string): Promise<Run> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const run = await client.get(id);
    if (run.cleanup === "done") return run;
    if (Date.now() >= deadline) throw new Error(`cleanup not confirmed for ${id}: ${run.cleanup}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

function unlockDirectories(path: string): void {
  chmodSync(path, 0o700);
  for (const entry of readdirSync(path, { withFileTypes: true }))
    if (entry.isDirectory()) unlockDirectories(join(path, entry.name));
}

describe.runIf(process.env.ORBIT_E2E === "1")("real warm candidate export", () => {
  beforeAll(async () => {
    expect(await docker.imageExists(image), "prepare the local test image before this check").toBe(
      true,
    );
    root = mkdtempSync(join(tmpdir(), "orbit-warm-export-real-"));
    daemon = await startDaemon(orbitPaths({ ORBIT_HOME: join(root, "home") }), {
      port: 0,
      tickMs: 100,
    });
    client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
  });

  afterAll(async () => {
    let cleaned = false;
    try {
      if (client)
        for (const run of await client.list({ limit: 100 })) {
          if (!isTerminal(run.state)) await client.cancel(run.id);
          expect((await finish(run.id)).lease?.state).toBe("released");
        }
      cleaned = true;
    } finally {
      await daemon?.stop();
      if (root && cleaned) {
        unlockDirectories(root);
        rmSync(root, { recursive: true, force: true });
      }
    }
  }, 90_000);

  it("captures an independent bundle and rejects unsafe exports without altering prior output", async () => {
    const submitted = await client.submit({
      name: "Warm candidate export fixture",
      image,
      network: false,
      resources: { cpus: 1, memGB: 1, gpus: 0 },
      timeoutMin: 5,
      warm: { idleTimeoutMin: 2 },
      command: [
        "sh",
        "-c",
        'mkdir -p "$ORBIT_OUTPUT/bundle/skills"; printf "Check the result.\\n" > "$ORBIT_OUTPUT/bundle/AGENTS.md"; printf "Verify the output.\\n" > "$ORBIT_OUTPUT/bundle/skills/check.md"',
      ],
    });
    const first = await waitStep(submitted.id, 0);
    expect(first.containerId).toBeTruthy();
    const source = join(daemon.runs.dirs(first.id).output, "warm/0000/output/bundle");
    const original = inspectBundle(source);
    const out = join(root, "candidate-a");
    const unauthorized = await fetch(
      `${daemon.url}/api/v1/runs/${first.id}/warm/steps/initial/export-bundle`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ out }),
      },
    );
    expect(unauthorized.status).toBe(401);
    expect(existsSync(out)).toBe(false);
    const exported = await client.exportWarmBundle(first.id, "initial", {
      out,
      expectedDigest: original.digest,
    });
    expect(exported).toMatchObject({
      runId: first.id,
      requestId: "initial",
      directory: join(out, "bundle"),
      manifest: join(out, "export.json"),
      bundleDigest: original.digest,
      files: original.files,
      bytes: original.bytes,
    });
    expect(JSON.parse(readFileSync(exported.manifest, "utf8"))).toEqual(exported);
    expect(inspectBundle(exported.directory)).toEqual(original);
    expect(statSync(join(exported.directory, "AGENTS.md")).mode & 0o222).toBe(0);
    const history = await client.warmBundleExports(first.id);
    expect(history.entries[0]?.receipt).toEqual(exported);
    const eventSeq = history.entries[0]?.seq;

    const badDigest = join(root, "wrong-digest");
    await expect(
      client.exportWarmBundle(first.id, "initial", {
        out: badDigest,
        expectedDigest: "0".repeat(64),
      }),
    ).rejects.toThrow(/digest/i);
    expect(existsSync(badDigest)).toBe(false);
    for (const existing of [out, join(root, "empty-directory")]) {
      if (existing !== out) mkdirSync(existing);
      await expect(client.exportWarmBundle(first.id, "initial", { out: existing })).rejects.toThrow(
        /exist/i,
      );
    }
    const occupied = join(root, "occupied-directory");
    mkdirSync(occupied);
    writeFileSync(join(occupied, "keep.txt"), "existing user file\n");
    await expect(client.exportWarmBundle(first.id, "initial", { out: occupied })).rejects.toThrow(
      /exist/i,
    );
    expect(readFileSync(join(occupied, "keep.txt"), "utf8")).toBe("existing user file\n");

    await client.warmStep(first.id, {
      requestId: "mutate-earlier-candidate",
      command: [
        "sh",
        "-c",
        'printf "Changed by a later step.\\n" > /orbit/output/warm/0000/output/bundle/AGENTS.md; mkdir "$ORBIT_OUTPUT/bundle"; printf "current\\n" > "$ORBIT_OUTPUT/bundle/AGENTS.md"; sleep 30',
      ],
    });
    await waitStep(first.id, 1, "running");
    expect(await client.recoverWarmBundle(first.id, "initial", { out, eventSeq })).toMatchObject({
      receipt: exported,
      eventSeq,
    });
    await expect
      .poll(() => readFileSync(join(source, "AGENTS.md"), "utf8"), { timeout: 10_000 })
      .toBe("Changed by a later step.\n");
    const activeOut = join(root, "active-export");
    await expect(
      client.exportWarmBundle(first.id, "mutate-earlier-candidate", { out: activeOut }),
    ).rejects.toThrow(/running|active|succeed|complete|finish/i);
    expect(existsSync(activeOut)).toBe(false);
    await client.cancelWarmStep(first.id, "mutate-earlier-candidate");
    const second = await waitStep(first.id, 1, "cancelled");
    expect(second.containerId).toBe(first.containerId);
    expect(readFileSync(join(source, "AGENTS.md"), "utf8")).toBe("Changed by a later step.\n");
    expect(readFileSync(join(exported.directory, "AGENTS.md"), "utf8")).toBe("Check the result.\n");
    expect(inspectBundle(exported.directory)).toEqual(original);
    expect(JSON.parse(readFileSync(exported.manifest, "utf8"))).toEqual(exported);
    const changedOut = join(root, "changed-source");
    await expect(
      client.exportWarmBundle(first.id, "initial", {
        out: changedOut,
        expectedDigest: original.digest,
      }),
    ).rejects.toThrow(/digest/i);
    expect(existsSync(changedOut)).toBe(false);

    await client.warmStep(first.id, {
      requestId: "unsafe-link",
      command: [
        "sh",
        "-c",
        'mkdir "$ORBIT_OUTPUT/bundle"; ln -s /etc/passwd "$ORBIT_OUTPUT/bundle/AGENTS.md"',
      ],
    });
    await waitStep(first.id, 2);
    const linkOut = join(root, "symlink-export");
    await expect(
      client.exportWarmBundle(first.id, "unsafe-link", { out: linkOut }),
    ).rejects.toThrow(/link|regular|outside/i);
    expect(existsSync(linkOut)).toBe(false);
    expect(inspectBundle(exported.directory)).toEqual(original);

    await client.closeWarm(first.id);
    expect(await finish(first.id)).toMatchObject({
      state: "succeeded",
      cleanup: "done",
      lease: { state: "released" },
    });
    expect(await docker.inspectContainer(first.containerId as string)).toBeNull();
    await daemon.stop();
    daemon = await startDaemon(orbitPaths({ ORBIT_HOME: join(root, "home") }), {
      port: 0,
      tickMs: 100,
    });
    client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
    expect((await client.warmBundleExports(first.id)).entries[0]?.receipt).toEqual(exported);
    expect(await client.recoverWarmBundle(first.id, "initial", { out, eventSeq })).toMatchObject({
      receipt: exported,
      eventSeq,
    });
  }, 90_000);

  it("rejects a candidate whose command lost its completion receipt", async () => {
    const submitted = await client.submit({
      name: "Warm lost receipt export fixture",
      image,
      network: false,
      resources: { cpus: 1, memGB: 1, gpus: 0 },
      timeoutMin: 2,
      warm: {},
      command: [
        "sh",
        "-c",
        'mkdir "$ORBIT_OUTPUT/bundle"; printf "Incomplete candidate.\\n" > "$ORBIT_OUTPUT/bundle/AGENTS.md"; sleep 30',
      ],
    });
    const running = await waitStep(submitted.id, 0, "running");
    const source = join(daemon.runs.dirs(submitted.id).output, "warm/0000/output/bundle/AGENTS.md");
    await expect.poll(() => existsSync(source), { timeout: 10_000 }).toBe(true);
    const label = execFileSync(
      "docker",
      [
        "inspect",
        "--format",
        '{{index .Config.Labels "orbit.run"}}',
        running.containerId as string,
      ],
      { encoding: "utf8" },
    ).trim();
    expect(label).toBe(submitted.id);
    execFileSync("docker", ["kill", running.containerId as string]);
    const ended = await finish(submitted.id);
    expect(ended.warm?.steps[0]?.state).toBe("lost");
    const out = join(root, "lost-receipt");
    await expect(client.exportWarmBundle(submitted.id, "initial", { out })).rejects.toThrow(
      /lost|uncertain|succeed|complete/i,
    );
    expect(existsSync(out)).toBe(false);
    expect(ended.lease?.state).toBe("released");
  }, 60_000);
});
