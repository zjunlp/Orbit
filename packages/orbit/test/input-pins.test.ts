import { createHash } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempDisposableSync,
  renameSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { contentDigest, fileSha256 } from "../src/lib/content-digest.ts";
import { pinInput, verifyInputs } from "../src/lib/input-pins.ts";

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

it("preserves depth-first input identities across read boundaries and sibling batches", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "orbit-input-order-"));
  const root = dir.path;
  mkdirSync(join(root, "a"));
  mkdirSync(join(root, "a", "empty"));
  const entries: [string, string, number][] = [
    ["", "directory", 0],
    ["a", "directory", 0],
    ["a/empty", "directory", 0],
  ];
  const sizes = [0, 1, 65_535, 65_536, 65_537, 131_077, 2, 3, 4, 5, 6, 7];
  for (const [index, size] of sizes.entries()) {
    const name = index === 0 ? "a/zero" : `b${String(index).padStart(2, "0")}`;
    const bytes = Buffer.alloc(size, index);
    const file = join(root, name);
    writeFileSync(file, bytes);
    chmodSync(file, index % 2 ? 0o754 : 0o600);
    entries.push([name, sha(bytes), index % 2 ? 0o110 : 0]);
  }
  const budget = { entries: 0, bytes: 0 };
  const pin = await pinInput(root, budget);
  expect(pin).toEqual({ path: root, digest: contentDigest(entries) });
  expect(budget).toEqual({ entries: entries.length, bytes: sizes.reduce((a, b) => a + b) });
  await verifyInputs([pin]);
  chmodSync(join(root, "b01"), 0o700);
  await expect(verifyInputs([pin])).rejects.toThrow(/changed/);
});

it("does not switch the reviewed file while waiting for a hashing slot", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "orbit-input-replace-"));
  const path = join(dir.path, "before");
  const fresh = join(dir.path, "after");
  writeFileSync(path, "one");
  const first = lstatSync(path, { bigint: true });
  writeFileSync(fresh, "two");
  renameSync(fresh, path);
  await expect(fileSha256(path, first)).rejects.toThrow(/changed/);
  const second = lstatSync(path, { bigint: true });
  truncateSync(path, 128 * 1024 ** 2);
  await expect(fileSha256(path, second)).rejects.toThrow(/changed/);
  await expect(pinInput(path, undefined, { maxBytes: 32 })).rejects.toThrow(/limit/);
  renameSync(path, fresh);
  symlinkSync(fresh, path);
  await expect(fileSha256(path, second)).rejects.toThrow(/ELOOP|changed/);
  await expect(pinInput(path)).rejects.toThrow(/symbolic link/);
});

it("releases slots after failed opens and still supports ordinary unpinned streams", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "orbit-input-streams-"));
  const path = join(dir.path, "bytes");
  const failures = await Promise.allSettled(Array.from({ length: 64 }, () => fileSha256(path)));
  expect(failures.every((result) => result.status === "rejected")).toBe(true);
  const bytes = Buffer.alloc(65_539, 89);
  writeFileSync(path, bytes);
  const results = await Promise.all(Array.from({ length: 32 }, () => fileSha256(path)));
  expect(new Set(results)).toEqual(new Set([sha(bytes)]));
});
