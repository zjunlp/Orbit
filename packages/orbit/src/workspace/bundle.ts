// Content-addressed code bundles moved from the primary to worker nodes. A bundle is a directory
// (a code snapshot, a Dockerfile context or a method bundle) identified by the hash of its tree; a
// worker keeps each received bundle once under `cache/bundles/<hash>` and reuses it for later runs.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, renameSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PassThrough, Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { UserError } from "../lib/errors.ts";
import { pinInput } from "../lib/input-pins.ts";
import { discardStaging, holdDirectory } from "../lib/safe-fs.ts";

export const MAX_BUNDLE_BYTES = 2 * 1024 ** 3;
export const isBundleHash = (h: string) => /^[0-9a-f]{64}$/.test(h);

/** Re-read the bytes and modes tar transports, including the directory named by -C. */
export async function treeHash(dir: string, maxBytes = MAX_BUNDLE_BYTES): Promise<string> {
  const root = await realpath(dir);
  if (!(await lstat(root)).isDirectory()) throw new Error(`expected a bundle directory: ${dir}`);
  const budget = { entries: 0, bytes: 0 };
  const options = { maxBytes, maxEntries: Infinity, preserveTree: true, fresh: true };
  try {
    const { digest } = await pinInput(root, budget, options);
    return createHash("sha256").update("orbit-tree-v3\0").update(digest).digest("hex");
  } catch (error) {
    if (budget.bytes > maxBytes)
      throw new Error(`bundle exceeds ${Math.round(maxBytes / 1024 ** 2)} MiB: ${dir}`);
    throw error;
  }
}

/**
 * A gzip tar stream of `dir`'s contents. tar's output is piped at once into the returned stream: a
 * child's stdout nobody reads yet is drained and discarded by Node when the child exits, which
 * would lose small bundles read after a delay. It ends only once tar has exited successfully.
 */
export function packBundle(dir: string): Readable {
  const child = spawn("tar", ["-czf", "-", "-C", dir, "."], { stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  child.stderr.on("data", (d: Buffer) => {
    err += d.toString();
  });
  const out = new PassThrough();
  out.on("close", () => {
    if (child.exitCode === null) child.kill("SIGKILL");
  });
  child.stdout.pipe(out, { end: false });
  child.on("error", (e) => out.destroy(e));
  child.on("close", (code) => {
    if (code === 0) out.end();
    else out.destroy(new Error(`tar failed (${code}): ${err.trim()}`));
  });
  return out;
}

export const bundleDir = (root: string, hash: string) => join(root, hash);

/** Probe only the cache layout. The worker checks content before using it for a new run. */
export function cachedBundle(root: string, hash: string): string | null {
  if (!isBundleHash(hash)) throw new UserError(`bad bundle hash: ${hash}`);
  const dest = bundleDir(root, hash);
  for (const path of [dirname(root), root, dest]) {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) return null;
    if (!entry.isDirectory()) throw new UserError(`expected a real bundle directory: ${path}`);
  }
  return dest;
}

function byteLimit(maxBytes: number, kind: string): Transform {
  let bytes = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      done(bytes > maxBytes ? new Error(`${kind} bundle exceeds ${maxBytes} bytes`) : null, chunk);
    },
  });
}

/**
 * Unpack a tar stream into `root/<hash>` after checking that its tree hashes to `hash`. Idempotent:
 * an existing bundle is kept (a concurrent upload of the same content is not an error).
 */
export async function receiveBundle(
  root: string,
  hash: string,
  body: Readable | ReadableStream<Uint8Array>,
  maxBytes = MAX_BUNDLE_BYTES,
  signal?: AbortSignal,
  checkStorage?: () => void,
): Promise<string> {
  // A Node stream can fail before the pipeline attaches, including immediately after fromWeb.
  // The pipeline will still see the recorded error.
  const observe = (stream: Readable) => stream.once("error", () => {});
  let input = body instanceof Readable ? observe(body) : body;
  using scope = new DisposableStack();
  let tmp: string | undefined;
  let checkStaging: ReturnType<typeof holdDirectory> | undefined;
  try {
    signal?.throwIfAborted();
    checkStorage?.();
    const cached = cachedBundle(root, hash);
    if (cached) return cached;
    if (!(input instanceof Readable))
      input = observe(Readable.fromWeb(input as import("node:stream/web").ReadableStream));
    const dest = bundleDir(root, hash);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const verifyRoot = holdDirectory(scope, root);
    tmp = mkdtempSync(join(root, `.in-${hash.slice(0, 8)}-`));
    const verifyStaging = holdDirectory(scope, tmp);
    checkStaging = () => {
      checkStorage?.();
      verifyRoot();
      return verifyStaging();
    };
    // tar can defer -C until data arrives. Enter the original staging directory at spawn.
    const child = spawn(
      "tar",
      ["-xf", "-", "--ignore-zeros", "--no-same-owner", "--same-permissions"],
      { cwd: tmp, stdio: ["pipe", "ignore", "pipe"] },
    );
    let err = "";
    child.stderr.on("data", (d: Buffer) => {
      err = (err + d.toString()).slice(-16_384);
    });
    const done = new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (c) => resolve(c ?? 1));
    });
    try {
      await Promise.all([
        pipeline(
          input,
          byteLimit(maxBytes, "compressed"),
          createGunzip(),
          byteLimit(maxBytes, "unpacked"),
          child.stdin,
          { signal },
        ),
        done.then((code) => {
          if (code !== 0) throw new Error(`tar failed (${code}): ${err.trim()}`);
        }),
      ]);
    } catch (e) {
      input.destroy();
      child.kill("SIGKILL");
      await done.catch(() => {});
      throw e;
    }
    checkStaging();
    const got = await treeHash(tmp, maxBytes);
    checkStaging();
    if (got !== hash) throw new Error(`bundle hash mismatch: expected ${hash}, got ${got}`);
    signal?.throwIfAborted();
    if (cachedBundle(root, hash)) return dest;
    try {
      renameSync(tmp, dest);
      tmp = undefined;
      verifyStaging(dest);
    } catch (e) {
      if (!["ENOTEMPTY", "EEXIST"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
      if (!cachedBundle(root, hash)) throw e;
    }
    return dest;
  } finally {
    if (input instanceof Readable) input.destroy();
    else if (!input.locked) void input.cancel().catch(() => {});
    if (tmp && checkStaging) {
      try {
        checkStaging();
      } catch {
        // Preserve the transfer error and leave unknown directories untouched.
        tmp = undefined;
      }
      if (tmp) await discardStaging(tmp, checkStaging);
    }
  }
}
