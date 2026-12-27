import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
  it("rejects misspelled resource fields in plans and checks before connecting", async () => {
    const file = join(dir, "bad-resources.json");
    writeFileSync(file, JSON.stringify({ ...spec, resources: { cpu: 2, memGb: 6, gpu: 1 } }));
    const connect = vi.fn(async () => client);
    for (const option of ["--plan", "--check"]) {
      const program = new Command().exitOverride();
      registerSubmission(program, connect);
      await expect(program.parseAsync(["submit", file, option], { from: "user" })).rejects.toThrow(
        /resources/,
      );
    }
    expect(connect).not.toHaveBeenCalled();
  });
});

describe("artifact streaming", () => {
  const connect = async () => client;
  it("checks the local destination before connecting to a daemon", async () => {
    const dest = join(dir, "notes");
    writeFileSync(dest, "keep");
    const connect = vi.fn(async () => {
      throw new Error("unexpected daemon start");
    });
    for (const file of [dest, join(dir, "absent", "file"), `${dir}/missing/`]) {
      const program = new Command().exitOverride();
      registerSubmission(program, connect);
      await expect(
        program.parseAsync(["artifact", "run", "file", "-o", file], { from: "user" }),
      ).rejects.toThrow(/already exists|ENOENT|file path/);
    }
    expect(connect).not.toHaveBeenCalled();
    expect(readFileSync(dest, "utf8")).toBe("keep");
  });

  it("encodes filenames, authenticates and preserves binary bytes", async () => {
    const bytes = new Uint8Array([0, 255, 13, 10, 128]);
    const fetcher = vi.fn(async () => new Response(bytes));
    vi.stubGlobal("fetch", fetcher);
    const dest = join(dir, "binary");
    await downloadArtifact(connect, "run one", "dir/a #?.bin", dest);
    expect(readFileSync(dest)).toEqual(Buffer.from(bytes));
    expect(fetcher).toHaveBeenCalledWith(
      "http://127.0.0.1:7717/api/v1/runs/run%20one/files/dir/a%20%23%3F.bin",
      expect.objectContaining({ headers: { authorization: "Bearer fixture" }, redirect: "error" }),
    );
    await expect(downloadArtifact(connect, "r", "a", dest)).rejects.toThrow(/already exists/);
    expect(readFileSync(dest)).toEqual(Buffer.from(bytes));
  });
  it("rejects traversal locally and retains daemon errors", async () => {
    const fetcher = vi.fn(async () => Response.json({ error: "gone" }, { status: 404 }));
    vi.stubGlobal("fetch", fetcher);
    for (const path of ["/etc/passwd", "../x", "a/../x", "a//x", "a\\b", "."])
      await expect(client.file("r", path)).rejects.toThrow(/relative/);
    const connect = vi.fn(async () => client);
    const program = new Command().exitOverride();
    registerSubmission(program, connect);
    await expect(
      program.parseAsync(["artifact", "r", "./report.txt"], { from: "user" }),
    ).rejects.toThrow(/relative/);
    expect(connect).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    await expect(client.file("r", "missing")).rejects.toMatchObject({
      status: 404,
      message: "gone",
    });
  });
  it.each(["finish", "disconnect"])(
    "keeps partial data out of the destination and preserves a competing file on %s",
    async (result) => {
      const folder = mkdtempSync(join(dir, "receiving-"));
      const dest = join(folder, "artifact");
      let partial: boolean | undefined;
      const body = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            controller.enqueue(Uint8Array.of(0, 255));
          },
          pull(controller) {
            partial = existsSync(dest);
            writeFileSync(dest, "replacement");
            if (result === "disconnect") controller.error(new Error("disconnected"));
            else {
              controller.enqueue(Uint8Array.of(0, 255));
              controller.close();
            }
          },
        },
        { highWaterMark: 0 },
      );
      vi.stubGlobal("fetch", async () => new Response(body));
      await expect(downloadArtifact(connect, "r", "a", dest)).rejects.toThrow(
        result === "disconnect" ? /disconnected/ : /EEXIST/,
      );
      expect(partial).toBe(false);
      expect(readFileSync(dest, "utf8")).toBe("replacement");
      expect(readdirSync(folder)).toEqual(["artifact"]);
    },
  );
  it("discards the staged bytes in the original directory if the download folder moves", async () => {
    const folder = mkdtempSync(join(dir, "moving-"));
    const replacement = mkdtempSync(join(dir, "next-"));
    const moved = `${folder}.old`;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          renameSync(folder, moved);
          renameSync(replacement, folder);
          controller.enqueue(Uint8Array.of(1));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    vi.stubGlobal("fetch", async () => new Response(body));
    await expect(downloadArtifact(connect, "r", "a", join(folder, "artifact"))).rejects.toThrow(
      /changed/,
    );
    expect(readdirSync(folder)).toEqual([]);
    expect(readdirSync(moved)).toEqual([]);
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
    await expect(downloadArtifact(connect, "r", "a", dest)).rejects.toThrow(/disconnected/);
    expect(() => readFileSync(dest)).toThrow(/ENOENT/);
  });
  it.each(["created", "failed"])("cleans up an interrupt during open (%s)", (outcome) => {
    const folder = mkdtempSync(join(dir, "opening-"));
    const url = new URL("../src/cli/options.ts", import.meta.url).href;
    const script = `
      import fs from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      import { prepareOutputFile } from ${JSON.stringify(url)};
      const { open } = fs;
      fs.open = async (...args) => {
        const handle = ${outcome === "created"} ? await open(...args) : undefined;
        process.emit("SIGINT", "SIGINT");
        if (!handle) throw new Error("open failed");
        return handle;
      };
      syncBuiltinESMExports();
      using scope = new DisposableStack();
      await prepareOutputFile(scope, "download", "new")("content");
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: folder,
      timeout: 5000,
      encoding: "utf8",
    });
    expect(child.signal, child.stderr).toBe("SIGINT");
    expect(readdirSync(folder)).toEqual([]);
  });
  it("keeps the terminal interrupt status without leaving a partial file", () => {
    const folder = mkdtempSync(join(dir, "interrupt-"));
    const url = new URL("../src/cli/options.ts", import.meta.url).href;
    const script = `
      import { prepareOutputFile } from ${JSON.stringify(url)};
      using scope = new DisposableStack();
      const save = prepareOutputFile(scope, "download", "new");
      async function* data() {
        yield Buffer.from("partial");
        process.kill(process.pid, "SIGINT");
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
      await save(data());
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: folder,
      timeout: 5000,
      encoding: "utf8",
    });
    expect(child.signal, child.stderr).toBe("SIGINT");
    expect(readdirSync(folder)).toEqual([]);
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
