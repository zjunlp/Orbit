import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { Command } from "commander";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { waitAll } from "../src/cli/run.ts";
import { downloadArtifact, readRunSpec, registerSubmission } from "../src/cli/submission.ts";
import { ApiError, OrbitClient } from "../src/client/index.ts";
import { Run, RunSubmissionPlan } from "../src/contracts/index.ts";

import { contentDigest } from "../src/lib/content-digest.ts";

const dir = mkdtempSync(join(tmpdir(), "orbit-submit-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  process.exitCode = 0;
});
const client = new OrbitClient({ url: "http://127.0.0.1:7717", token: "fixture", pid: 1 });

describe("structured submissions", () => {
  const spec = { image: "fixture", command: ["echo", "spaces ' quotes $HOME 中文"] };
  it("parses a file and bounded chunked stdin without shell interpretation", async () => {
    const file = join(dir, "run.json");
    writeFileSync(file, JSON.stringify(spec));
    const bytes = Buffer.from(JSON.stringify(spec));
    const fromStdin = await readRunSpec(
      "-",
      Readable.from([bytes.subarray(0, 30), bytes.subarray(30)]),
    );
    expect(fromStdin).toEqual(await readRunSpec(file));
    expect(fromStdin.command).toEqual(spec.command);
  });
  it("refuses invalid UTF-8, oversized input and misspelled top-level fields", async () => {
    for (const bytes of [Buffer.from([0xff]), Buffer.alloc(1024 * 1024 + 1)])
      await expect(readRunSpec("-", Readable.from([bytes]))).rejects.toThrow();
    await expect(
      readRunSpec("-", Readable.from([Buffer.from(JSON.stringify({ ...spec, resource: {} }))])),
    ).rejects.toThrow(/resource/);
  });
});

describe("artifact streaming", () => {
  it("encodes filenames, authenticates and preserves binary bytes", async () => {
    const bytes = new Uint8Array([0, 255, 13, 10, 128]);
    const fetcher = vi.fn(async () => new Response(bytes));
    vi.stubGlobal("fetch", fetcher);
    const dest = join(dir, "binary");
    await downloadArtifact(client, "run one", "dir/a #?.bin", dest);
    expect(readFileSync(dest)).toEqual(Buffer.from(bytes));
    expect(fetcher).toHaveBeenCalledWith(
      "http://127.0.0.1:7717/api/v1/runs/run%20one/files/dir/a%20%23%3F.bin",
      expect.objectContaining({ headers: { authorization: "Bearer fixture" }, redirect: "error" }),
    );
    await expect(downloadArtifact(client, "r", "a", dest)).rejects.toThrow(/EEXIST/);
    expect(readFileSync(dest)).toEqual(Buffer.from(bytes));
  });
  it("rejects traversal locally and retains daemon errors", async () => {
    const fetcher = vi.fn(async () => Response.json({ error: "gone" }, { status: 404 }));
    vi.stubGlobal("fetch", fetcher);
    for (const path of ["/etc/passwd", "../x", "a/../x", "a//x", "a\\b", "."])
      await expect(client.file("r", path)).rejects.toThrow(/relative/);
    expect(fetcher).not.toHaveBeenCalled();
    await expect(client.file("r", "missing")).rejects.toMatchObject({
      status: 404,
      message: "gone",
    });
  });
  it("removes only its own incomplete download on a transport error", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error("disconnected"));
            },
          }),
        ),
    );
    const dest = join(dir, "partial");
    await expect(downloadArtifact(client, "r", "a", dest)).rejects.toThrow(/disconnected/);
    expect(() => readFileSync(dest)).toThrow(/ENOENT/);
  });
});

it("keeps execution success separate from cleanup failure in the wait exit status", async () => {
  const run = Run.parse({
    id: "r",
    spec: { backend: "process", command: ["true"] },
    state: "succeeded",
    reason: null,
    exitCode: 0,
    node: "fixture",
    image: null,
    containerId: null,
    lease: null,
    code: null,
    note: "",
    cleanup: "failed",
    createdAt: "2026-12-02T00:00:00Z",
    startedAt: null,
    endedAt: null,
  });
  vi.spyOn(client, "get").mockResolvedValue(run);
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  await waitAll(client, [run.id], true, true);
  expect(JSON.parse(output.mock.calls[0]?.[0] as string)).toMatchObject({
    state: "succeeded",
    cleanup: "failed",
  });
  expect(process.exitCode).toBe(1);
});

it("plans the complete canonical submission without connecting", async () => {
  const file = join(dir, "plan.json");
  const input = {
    image: "fixture",
    command: ["echo", "中文 𝄞"],
    resources: { cpus: 1.0, memGB: 2.5 },
    env: { "10": "ten", "2": "two" },
  };
  writeFileSync(file, JSON.stringify(input));
  const connect = vi.fn();
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  const program = new Command();
  registerSubmission(program, connect);
  await program.parseAsync([
    "node",
    "orbit",
    "submit",
    file,
    "--plan",
    "--json",
    "--folder",
    "study",
  ]);
  const plan = RunSubmissionPlan.parse(JSON.parse(String(output.mock.calls.at(-1)?.[0])));
  expect(plan.payloadDigest).toBe(contentDigest({ spec: plan.spec, folder: "study" }));
  expect(plan.spec.command).toEqual(input.command);
  expect(plan.spec.resources.gpus).toBe(0);
  expect(connect).not.toHaveBeenCalled();
});

it.each([409, 400, 500])(
  "reports submission HTTP %i without losing rejection semantics",
  async (status) => {
    const file = join(dir, "rejection.json");
    writeFileSync(file, JSON.stringify({ image: "fixture", command: ["true"] }));
    vi.spyOn(client, "check").mockResolvedValue({ ok: true, checks: [] });
    vi.spyOn(client, "submit").mockRejectedValue(new ApiError(status, "fixture rejection"));
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    const program = new Command();
    registerSubmission(program, async () => client);
    await program.parseAsync(["node", "orbit", "submit", file, "--json"]);
    expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toEqual({
      error: {
        kind: status < 500 ? "rejected" : "uncertain",
        status,
        message: "fixture rejection",
      },
    });
    expect(process.exitCode).toBe(1);
  },
);
