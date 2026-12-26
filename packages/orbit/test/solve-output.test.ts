// Real archives and local directories. Only the worker HTTP response is a double.
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { afterAll, expect, it, vi } from "vitest";
import { NodeClient } from "../src/cluster/client.ts";
import { inspectSolveOutput, retainSolveOutput } from "../src/cluster/solve-output.ts";
import { StorageUnavailable } from "../src/lib/errors.ts";
import { directoryIdentity } from "../src/lib/safe-fs.ts";
import { packBundle, treeHash } from "../src/workspace/bundle.ts";

const home = mkdtempSync(join(tmpdir(), "orbit-solve-output-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

async function archive(source: string) {
  return new Response(new Uint8Array(await buffer(packBundle(source))), {
    headers: { "x-orbit-tree": await treeHash(source) },
  });
}

async function fixture() {
  const root = mkdtempSync(join(home, "mirror-"));
  const source = join(root, "worker");
  const parent = join(root, "run");
  const output = join(parent, "output");
  mkdirSync(source);
  mkdirSync(output, { recursive: true });
  writeFileSync(join(source, "answer"), "original");
  const identity = directoryIdentity(parent);
  const checkParent = () => {
    if (directoryIdentity(parent) !== identity) throw new StorageUnavailable("Run replaced");
  };
  const hash = await treeHash(source);
  const bytes = await buffer(packBundle(source));
  const headers = { "x-orbit-tree": hash };
  const response = (duringRead?: () => void) =>
    new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            duringRead?.();
            controller.enqueue(bytes);
            controller.close();
          },
        },
        { highWaterMark: 0 },
      ),
      { headers },
    );
  const client = new NodeClient("http://fixture.invalid", "fixture");
  const request = vi.spyOn(client, "request").mockImplementation(async () => response());
  const retain = (onCheck?: () => void) =>
    retainSolveOutput(client, "run", output, () => {
      checkParent();
      onCheck?.();
    });
  return { root, parent, source, output, request, response, headers, retain };
}

it.each(["link", "directory", "recreated directory"])(
  "retries after output is replaced by a %s during a transfer",
  async (kind) => {
    const { root, parent, source, output, request, response, retain } = await fixture();
    const original = join(root, "original");
    request.mockResolvedValueOnce(
      response(() => {
        if (kind === "recreated directory") rmdirSync(output);
        else renameSync(output, original);
        if (kind === "link") symlinkSync(source, output);
        else mkdirSync(output);
      }),
    );
    await expect(retain()).rejects.toBeInstanceOf(StorageUnavailable);
    expect(readdirSync(parent)).toEqual(["output"]);
    expect(readFileSync(join(source, "answer"), "utf8")).toBe("original");
    renameSync(output, join(root, "replacement"));
    if (kind === "recreated directory") mkdirSync(output);
    else renameSync(original, output);
    await expect(retain()).resolves.toEqual({ digest: (await inspectSolveOutput(source)).digest });
  },
);

it("cancels an unused response if the parent changed before the request returned", async () => {
  const { root, parent, request, headers, retain } = await fixture();
  const cancel = vi.fn();
  request.mockImplementationOnce(async () => {
    renameSync(parent, join(root, "previous"));
    mkdirSync(parent);
    return new Response(new ReadableStream({ cancel }), { headers });
  });
  await expect(retain()).rejects.toThrow(/Run replaced/);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(readdirSync(parent)).toEqual([]);
});

it("leaves a replaced staging directory untouched", async () => {
  const { root, parent, request, response, retain } = await fixture();
  let staging = "";
  request.mockResolvedValueOnce(
    response(() => {
      const name = readdirSync(parent).find((n) => n.startsWith(".solve-"));
      if (!name) throw new Error("missing staging");
      staging = join(parent, name);
      renameSync(staging, join(root, "previous"));
      mkdirSync(staging);
      writeFileSync(join(staging, "keep"), "unrelated");
    }),
  );
  await expect(retain()).rejects.toBeInstanceOf(StorageUnavailable);
  expect(readFileSync(join(staging, "keep"), "utf8")).toBe("unrelated");
});

it("never installs or deletes a candidate exchanged during the content check", async () => {
  const { root, parent, output, headers, retain } = await fixture();
  let candidate = "";
  const transfer = retain(() => {
    if (candidate) return;
    const stage = readdirSync(parent).find((name) => name.startsWith(".solve-"));
    if (!stage) return;
    const path = join(parent, stage, headers["x-orbit-tree"]);
    if (!directoryIdentity(path)) return;
    candidate = path;
    // Exchange the tree on the next async boundary once extraction is complete.
    queueMicrotask(() => {
      renameSync(path, join(root, "previous"));
      mkdirSync(path);
      writeFileSync(join(path, "answer"), "unrelated");
    });
  });
  await expect(transfer).rejects.toBeInstanceOf(StorageUnavailable);
  expect(readFileSync(join(candidate, "answer"), "utf8")).toBe("unrelated");
  expect(readdirSync(output)).toEqual([]);
});

it("reuses an installed tree only for its original digest", async () => {
  const { output, parent, source, request, retain } = await fixture();
  const receipt = await retain();
  const identity = directoryIdentity(output);
  expect(receipt).toEqual({ digest: (await inspectSolveOutput(source)).digest });
  expect(await retain()).toEqual(receipt);
  expect(directoryIdentity(output)).toBe(identity);
  writeFileSync(join(source, "answer"), "different");
  request.mockResolvedValueOnce(await archive(source));
  await expect(retain()).rejects.toThrow(/conflict/);
  expect(readFileSync(join(output, "answer"), "utf8")).toBe("original");
  expect(readdirSync(parent)).toEqual(["output"]);
});

it("keeps installed output intact when an identical read-only retry is discarded", async () => {
  const { parent, output, source, request, retain } = await fixture();
  chmodSync(source, 0o555);
  try {
    request.mockResolvedValueOnce(await archive(source));
    const receipt = await retain();
    expect(receipt).toHaveProperty("digest");
    const identity = directoryIdentity(output);
    request.mockResolvedValueOnce(await archive(source));
    expect(await retain()).toEqual(receipt);
    expect(directoryIdentity(output)).toBe(identity);
    expect(statSync(source).mode & 0o777).toBe(0o555);
    expect(statSync(output).mode & 0o777).toBe(0o555);
    expect(readdirSync(parent)).toEqual(["output"]);
  } finally {
    chmodSync(source, 0o700);
    chmodSync(output, 0o700);
  }
});

it("keeps rejected remote content distinct from a local storage error", async () => {
  const { parent, output, source, request, headers, retain } = await fixture();
  const cancel = vi.fn();
  request.mockResolvedValueOnce(new Response(new ReadableStream({ cancel })));
  await expect(retain()).resolves.toMatchObject({
    error: expect.stringContaining("remote solve output"),
  });
  expect(cancel).toHaveBeenCalledTimes(1);
  request.mockResolvedValueOnce(new Response("not gzip", { headers }));
  await expect(retain()).resolves.toHaveProperty("error");
  symlinkSync("answer", join(source, "link"));
  request.mockResolvedValueOnce(await archive(source));
  await expect(retain()).resolves.toHaveProperty("error");
  expect(readdirSync(parent)).toEqual(["output"]);
  expect(readdirSync(output)).toEqual([]);
});

it("retries an interrupted response body without keeping a partial archive", async () => {
  const { parent, request, headers, retain } = await fixture();
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.error(new TypeError("transfer interrupted"));
    },
  });
  request.mockResolvedValueOnce(new Response(body, { headers }));
  await expect(retain()).rejects.toThrow("transfer interrupted");
  expect(readdirSync(parent)).toEqual(["output"]);
  await expect(retain()).resolves.toHaveProperty("digest");
});
