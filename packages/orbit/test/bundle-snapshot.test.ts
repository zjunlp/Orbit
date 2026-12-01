// Real files, with explicit syscall hooks to reproduce a container changing paths during capture.
import {
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { copyInspectedBundle, inspectBundle } from "../src/lib/bundle.ts";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    openSync: vi.fn(fs.openSync),
    readSync: vi.fn(fs.readSync),
    writeFileSync: vi.fn(fs.writeFileSync),
  };
});
const roots: string[] = [];
afterEach(() => {
  vi.mocked(openSync).mockReset();
  vi.mocked(readSync).mockReset();
  vi.mocked(writeFileSync).mockReset();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
async function fixture() {
  const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
  vi.mocked(openSync).mockImplementation(fs.openSync);
  vi.mocked(readSync).mockImplementation(fs.readSync);
  vi.mocked(writeFileSync).mockImplementation(fs.writeFileSync);
  const root = mkdtempSync(join(tmpdir(), "orbit-bundle-snapshot-"));
  roots.push(root);
  const source = join(root, "bundle");
  const outside = join(root, "outside");
  mkdirSync(join(source, "sub"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(source, "sub/file"), "safe bytes", { mode: 0o751 });
  writeFileSync(join(outside, "file"), "private bytes");
  return { fs, root, source, outside };
}

it("checks the opened descriptor before reading when a parent directory changes into a symlink", async () => {
  const f = await fixture();
  vi.mocked(openSync).mockImplementationOnce((path, flags, mode) => {
    renameSync(join(f.source, "sub"), join(f.source, "original"));
    symlinkSync(f.outside, join(f.source, "sub"));
    return f.fs.openSync(path, flags, mode);
  });
  const visit = vi.fn();
  expect(() => inspectBundle(f.source, visit, { confined: true, rejectLinks: true })).toThrow(
    /opened file leaves/,
  );
  expect(readSync).not.toHaveBeenCalled();
  expect(visit).not.toHaveBeenCalled();
});

it("rejects a redirected root before opening any file", async () => {
  const f = await fixture();
  expect(() =>
    inspectBundle(f.outside, undefined, { confined: true, confinedTo: f.source }),
  ).toThrow(/root leaves/);
  expect(openSync).not.toHaveBeenCalled();
});

it("rejects a file changed during its read before exposing captured bytes", async () => {
  const f = await fixture();
  vi.mocked(readSync).mockImplementationOnce((...args) => {
    const count = f.fs.readSync(...args);
    truncateSync(join(f.source, "sub/file"), 0);
    return count;
  });
  const visit = vi.fn();
  expect(() => inspectBundle(f.source, visit, { confined: true, rejectLinks: true })).toThrow(
    /changed during inspection/,
  );
  expect(visit).not.toHaveBeenCalled();
});

it("captures bytes and executable mode from the same descriptor without changing legacy digest behavior", async () => {
  const f = await fixture();
  const values: { file: string; data: Buffer; mode: number }[] = [];
  const original = inspectBundle(f.source);
  expect(
    inspectBundle(f.source, (file, data, mode) => values.push({ file, data, mode }), {
      confined: true,
      rejectLinks: true,
    }),
  ).toEqual(original);
  expect(values[0]?.file).toBe("sub/file");
  expect((values[0]?.mode ?? 0) & 0o111).toBe(0o111);
  writeFileSync(join(f.source, "sub/file"), "later mutation");
  expect(values[0]?.data.toString()).toBe("safe bytes");
  expect(inspectBundle(f.source).digest).not.toBe(original.digest);
  expect(readdirSync(f.source)).toEqual(["sub"]);
});

it("installs only the checked snapshot bytes even if the source changes before the destination write", async () => {
  const f = await fixture();
  const digest = inspectBundle(f.source).digest;
  const destination = join(f.root, "installed");
  vi.mocked(writeFileSync).mockImplementationOnce((...args) => {
    f.fs.writeFileSync(join(f.source, "sub/file"), "Changed after the digest check");
    return f.fs.writeFileSync(...args);
  });
  copyInspectedBundle(f.source, destination, digest);
  expect(inspectBundle(destination).digest).toBe(digest);
  expect(inspectBundle(f.source).digest).not.toBe(digest);
  expect(f.fs.readFileSync(join(destination, "sub/file"), "utf8")).toBe("safe bytes");
});
