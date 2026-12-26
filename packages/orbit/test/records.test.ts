import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { StorageUnavailable } from "../src/lib/errors.ts";
import { Redactor } from "../src/lib/redact.ts";
import {
  dirBytes,
  downsample,
  listArtifacts,
  logFile,
  outputFile,
  readDiff,
  readLog,
  readMetrics,
  readOutputLog,
  safeJoin,
} from "../src/records/index.ts";

const dir = mkdtempSync(join(tmpdir(), "orbit-records-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("directory measurements", () => {
  it("distinguishes missing and empty directories and counts link metadata without traversing it", async () => {
    const root = join(dir, "size");
    expect(await dirBytes(root)).toBeNull();
    mkdirSync(root);
    expect(await dirBytes(root)).toBe(0);
    const file = join(root, "测试");
    writeFileSync(file, "sample");
    expect(await dirBytes(file)).toBe(6);
    writeFileSync(Buffer.concat([Buffer.from(`${root}/`), Buffer.of(0xff)]), "raw");
    const link = join(root, "loop");
    symlinkSync(root, link);
    expect(await dirBytes(root)).toBe(9 + lstatSync(link).size);
  });

  it("bounds parallel metadata reads and drains a failed batch before releasing its directory", async () => {
    const root = join(dir, "batch");
    mkdirSync(root);
    for (let i = 0; i < 513; i++) writeFileSync(join(root, `item-${i}`), "test");
    let active = 0;
    let peak = 0;
    let fail = true;
    const original = fs.lstat;
    const spy = vi.spyOn(fs, "lstat").mockImplementation(async (path, options) => {
      if (fail && String(path).endsWith("/item-97"))
        throw Object.assign(new Error("fixture read failure"), { code: "ENOENT" });
      active++;
      peak = Math.max(peak, active);
      try {
        return await original(path, options);
      } finally {
        active--;
      }
    });
    syncBuiltinESMExports();
    try {
      await expect(dirBytes(root)).rejects.toThrow(StorageUnavailable);
      expect(active).toBe(0);
      fail = false;
      expect(await dirBytes(root)).toBe(513 * 4);
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(64);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it.each(["before", "after"])("rejects a link swap %s opening a child directory", async (when) => {
    const root = join(dir, `swap-${when}`);
    const child = join(root, "sub");
    const outside = join(dir, `outside-${when}`);
    mkdirSync(child, { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(child, "safe"), "inside");
    writeFileSync(join(outside, "private"), "outside");
    const swap = () => {
      renameSync(child, `${child}.old`);
      symlinkSync(outside, child);
    };
    const original = fs.open;
    const stats = vi.spyOn(fs, "lstat");
    const spy = vi.spyOn(fs, "open").mockImplementation(async (path, flags, mode) => {
      if (!String(path).endsWith("/sub")) return original(path, flags, mode);
      if (when === "before") swap();
      const handle = await original(path, flags, mode);
      if (when === "after") swap();
      return handle;
    });
    syncBuiltinESMExports();
    try {
      await expect(dirBytes(root)).rejects.toThrow(StorageUnavailable);
      expect(lstatSync(child).isSymbolicLink()).toBe(true);
      expect(stats.mock.calls.some(([path]) => String(path).endsWith("/private"))).toBe(false);
    } finally {
      spy.mockRestore();
      stats.mockRestore();
      syncBuiltinESMExports();
    }
  });
});

describe("records", () => {
  it("refuses links and non-regular files for all Run record reads", async () => {
    const source = join(dir, "original");
    const link = join(dir, "link-to-record");
    writeFileSync(source, "fixture");
    symlinkSync(source, link);
    for (const read of [
      (file: string) => readLog(file, 0, 1024, true),
      logFile,
      readMetrics,
      readDiff,
    ]) {
      await expect(read(link)).rejects.toThrow("symbolic link");
      await expect(read(dir)).rejects.toThrow("regular file");
    }
    expect(await readDiff(join(dir, "not-written"))).toEqual({ patch: "", truncated: false });
    expect(await logFile(join(dir, "not-written"))).toBeNull();
  });

  it("downloads only the initial log bytes after append and replacement", async () => {
    const path = join(dir, "growing-download");
    const text = "中文 log\n".repeat(20_000);
    writeFileSync(path, text);
    const file = await logFile(path);
    expect(file?.size).toBe(Buffer.byteLength(text));
    appendFileSync(path, "later");
    renameSync(path, `${path}.old`);
    writeFileSync(path, "replacement");
    expect(await new Response(file?.body).text()).toBe(text);
    expect(await new Response((await logFile(path))?.body).text()).toBe("replacement");
  });

  it("keeps running log downloads redacted across chunks and withholds the unfinished tail", async () => {
    const path = join(dir, "redacted-download");
    const secret = "synthetic-passphrase";
    const prefix = "a".repeat(64 * 1024 - 5);
    writeFileSync(path, `${prefix + secret}\n${"b".repeat(40)}${secret.slice(0, 7)}`);
    const file = await logFile(path, undefined, new Redactor([secret]));
    const body = await new Response(file?.body).text();
    expect(body).toContain(`${prefix}[redacted]\n`);
    expect(body).not.toContain(secret.slice(0, 7));
  });

  it("limits oversized code diffs to a five MiB prefix", async () => {
    const path = join(dir, "large-diff");
    const limit = 5 * 1024 ** 2;
    writeFileSync(path, `${"x".repeat(limit)}tail`);
    const result = await readDiff(path);
    expect(result.truncated).toBe(true);
    expect(result.patch).toHaveLength(limit);
    expect(result.patch.endsWith("tail")).toBe(false);
    writeFileSync(path, "small\n");
    expect(await readDiff(path)).toEqual({ patch: "small\n", truncated: false });
    writeFileSync(path, `${"x".repeat(limit - 2)}甲\n`);
    const partial = await readDiff(path);
    expect(partial.truncated).toBe(true);
    expect(partial.patch).toHaveLength(limit - 2);
    expect(partial.patch.endsWith("x")).toBe(true);
  });

  it("flags incomplete Git output without confusing source code with a marker", async () => {
    const path = join(dir, "incomplete-diff");
    const marker = "# orbit: diff incomplete: git exited with 1\n";
    writeFileSync(path, `diff --git a/a b/a\n@@ -0,0 +1,2 @@\n+${marker}+example\u2028${marker}`);
    expect((await readDiff(path)).truncated).toBe(false);
    writeFileSync(path, `\n${marker}`);
    expect(await readDiff(path)).toEqual({ patch: `\n${marker}`, truncated: true });
  });

  it("keeps live downloads and log windows aligned before a split Unicode character", async () => {
    const path = join(dir, "unicode-live");
    const redactor = new Redactor(["abcdefgh", "abcdefgh123456"]);
    writeFileSync(path, `可见🚀abcdefgh123456/🧪${"z".repeat(12)}`);
    const page = await readLog(path, 0, 1024, false, redactor);
    expect(page.text).toBe("可见🚀[redacted]/");
    const file = await logFile(path, undefined, redactor);
    expect(await new Response(file?.body).text()).toBe(page.text);
  });

  it("makes progress with byte limits narrower than a single complete UTF-8 character", async () => {
    const path = join(dir, "unicode-small");
    writeFileSync(path, "你🚀a");
    let offset = 0;
    for (const char of ["你", "🚀", "a"]) {
      const page = await readLog(path, offset, 1, true);
      expect(page.text).toBe(char);
      expect(page.next).toBe(offset + Buffer.byteLength(char));
      offset = page.next;
    }
    appendFileSync(path, Buffer.from("🚀").subarray(0, 2));
    expect(await readLog(path, offset, 1, false)).toMatchObject({
      next: offset,
      text: "",
      eof: false,
    });
  });

  it("reads logs in chunks without splitting UTF-8 characters", async () => {
    const f = join(dir, "log.txt");
    writeFileSync(f, "ab中文\nline2\n");
    const first = await readLog(f, 0, 4, false); // "ab" + first byte of 中 would split
    expect(first.text).toBe("ab");
    const rest = await readLog(f, first.next, 1024, true);
    expect(first.text + rest.text).toBe("ab中文\nline2\n");
    expect(rest.eof).toBe(true);
    const tail = await readLog(f, -7, 1024, false);
    expect(tail.text).toBe("line2\n");
  });

  it.each(["fixture-secret-12345", "测试密钥测试密钥"])(
    "redacts a secret across byte windows: %s",
    async (secret) => {
      const f = join(dir, "secret.log");
      const prefix = "before 中文 ";
      const text = `${prefix}${secret} after\n`;
      writeFileSync(f, text);
      const redactor = new Redactor([secret]);
      const split = Buffer.byteLength(prefix) + 5;
      const first = await readLog(f, 0, split, true, redactor);
      const rest = await readLog(f, first.next, 1024, true, redactor);
      expect(first.text + rest.text).toBe(`${prefix}[redacted] after\n`);
      expect(rest.next).toBe(Buffer.byteLength(text));
      expect(rest.eof).toBe(true);
      expect((await readLog(f, split, 1024, true, redactor)).text).toBe(" after\n");
    },
  );

  it("holds a running log's unfinished secret until subsequent writes complete it", async () => {
    const f = join(dir, "growing.log");
    const secret = "fixture-secret-12345";
    const redactor = new Redactor([secret]);
    const prefix = "public line\n".repeat(5);
    writeFileSync(f, prefix + secret.slice(0, 7));
    const first = await readLog(f, 0, 1024, false, redactor);
    expect(first.text).toBe(prefix.slice(0, first.next));
    expect(first.eof).toBe(false);
    const waiting = await readLog(f, first.next, 1024, false, redactor);
    expect(waiting).toMatchObject({ text: "", next: first.next, eof: false });
    appendFileSync(f, `${secret.slice(7)}\n${"done\n".repeat(10)}`);
    const second = await readLog(f, first.next, 1024, false, redactor);
    const last = await readLog(f, second.next, 1024, true, redactor);
    expect(first.text + second.text + last.text).toBe(
      `${prefix}[redacted]\n${"done\n".repeat(10)}`,
    );
    expect(last.eof).toBe(true);
  });

  it("reads a bounded tail directly from a verified large output file descriptor", async () => {
    const file = join(dir, "bounded-output.log");
    const size = 128 * 1024 * 1024;
    const secret = "fixture-tail-secret-12345";
    const tail = Buffer.from(`${secret}\nFINAL\n`);
    const writer = await fs.open(file, "w+");
    await writer.truncate(size);
    await writer.write(tail, 0, tail.length, size - tail.length);
    await writer.close();
    const handle = await fs.open(file, "r");
    const read = vi.spyOn(handle, "read");
    const open = vi.spyOn(fs, "open").mockResolvedValue(handle);
    syncBuiltinESMExports();
    try {
      const result = await readOutputLog(
        dir,
        "bounded-output.log",
        -4096,
        4096,
        true,
        new Redactor([secret]),
      );
      expect(result).toMatchObject({ text: "FINAL\n", size, next: size, eof: true });
      expect(read).toHaveBeenCalledTimes(1);
      const call: unknown[] = [...(read.mock.calls[0] ?? [])];
      expect(call[2]).toBeLessThanOrEqual(4096 + 2 * Buffer.byteLength(secret));
      expect(call[3]).toBeGreaterThan(size - 8192);
      expect(handle.fd).toBe(-1);
    } finally {
      read.mockRestore();
      open.mockRestore();
      syncBuiltinESMExports();
      await handle.close();
    }
  });

  it("parses metrics, falling back to the line number as step", async () => {
    const f = join(dir, "metrics.jsonl");
    writeFileSync(
      f,
      '{"step": 10, "loss": 0.5}\nnot json\n{"loss": 0.25, "acc": 0.9, "tag": "x"}\n[1]\n',
    );
    const m = await readMetrics(f);
    expect(m.invalidLines).toBe(2);
    expect(m.series).toEqual([
      { key: "acc", points: [[3, 0.9]] },
      {
        key: "loss",
        points: [
          [10, 0.5],
          [3, 0.25],
        ],
      },
    ]);
    expect(m.summary).toEqual({ acc: 0.9, loss: 0.25 });
    expect((await readMetrics(join(dir, "missing"))).series).toEqual([]);
  });

  it("downsamples but keeps the last point", () => {
    const pts = Array.from({ length: 10 }, (_, i) => i);
    expect(downsample(pts, 4)).toEqual([0, 3, 6, 9]);
    expect(downsample(pts, 20)).toBe(pts);
  });

  it("refuses paths escaping the artifact directory", () => {
    expect(safeJoin("/a/b", "c/d.txt")).toBe("/a/b/c/d.txt");
    expect(safeJoin("/a/b", "../x")).toBeNull();
    expect(safeJoin("/a/b", "/etc/passwd")).toBeNull();
  });

  it("lists artifacts with portable separators", async () => {
    const root = join(dir, "portable");
    mkdirSync(join(root, "reports", "2026"), { recursive: true });
    writeFileSync(join(root, "top.json"), "{}");
    writeFileSync(join(root, "reports", "2026", "run.csv"), "a,b\n");
    const listed = await listArtifacts(root);
    expect(listed.truncated).toBe(false);
    expect(listed.files.map((f) => f.path).sort()).toEqual(["reports/2026/run.csv", "top.json"]);
    expect(listed.files.every((f) => !f.path.includes("\\"))).toBe(true);
  });

  it("scopes traversal before the file limit and keeps paths relative to the Run output", async () => {
    const root = join(dir, "many-artifacts");
    mkdirSync(join(root, "warm/0000/output"), { recursive: true });
    mkdirSync(join(root, "warm/0001/output/nested"), { recursive: true });
    for (let i = 0; i < 2001; i++) writeFileSync(join(root, "warm/0000/output", `${i}.txt`), "old");
    writeFileSync(join(root, "warm/0001/output/nested/result.txt"), "new");
    const all = await listArtifacts(root);
    expect(all.files).toHaveLength(2000);
    expect(all.truncated).toBe(true);
    const scoped = await listArtifacts(root, "warm/0001/output");
    expect(scoped.truncated).toBe(false);
    expect(scoped.files.map((file) => file.path)).toEqual(["warm/0001/output/nested/result.txt"]);
    expect((await listArtifacts(root, "warm/0000/output")).truncated).toBe(true);
    expect(await listArtifacts(root, "warm/0002/output")).toEqual({ files: [], truncated: false });
  });

  it.each(["../outside", "/etc", "a/../b", "a//b", "a/./b", "a/", "a\\b", "C:/data", "a\0b"])(
    "rejects unsafe artifact directory query %j",
    async (path) => {
      await expect(listArtifacts(dir, path)).rejects.toThrow(/Artifact path/);
    },
  );

  it("refuses directory symlinks including parent components and ignores unselected links", async () => {
    const root = join(dir, "directory-links");
    const outside = join(dir, "directory-private");
    mkdirSync(root);
    mkdirSync(join(outside, "nested"), { recursive: true });
    writeFileSync(join(outside, "nested/private.txt"), "private fixture");
    symlinkSync(outside, join(root, "escape"));
    await expect(listArtifacts(root, "escape")).rejects.toThrow(/symbolic link/);
    await expect(listArtifacts(root, "escape/nested")).rejects.toThrow(/symbolic link/);
    expect(await listArtifacts(root)).toEqual({ files: [], truncated: false });
  });

  it("reads the verified directory descriptor after its original path becomes an outside link", async () => {
    const root = join(dir, "directory-swap");
    const outside = join(dir, "directory-swap-private");
    mkdirSync(join(root, "sub"), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(root, "sub/public.txt"), "public fixture");
    writeFileSync(join(outside, "private.txt"), "private fixture");
    const original = fs.open;
    const spy = vi.spyOn(fs, "open").mockImplementation(async (path, flags, mode) => {
      const handle = await original(path, flags, mode);
      if (String(path).endsWith("/sub")) {
        renameSync(join(root, "sub"), join(root, "moved"));
        symlinkSync(outside, join(root, "sub"));
      }
      return handle;
    });
    syncBuiltinESMExports();
    try {
      const listed = await listArtifacts(root, "sub");
      expect(listed.files.map((file) => file.path)).toEqual(["sub/public.txt"]);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("refuses symlinks outside the output root and serves a verified descriptor after a directory swap", async () => {
    const root = join(dir, "output");
    const outside = join(dir, "outside");
    mkdirSync(join(root, "sub"), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(root, "sub", "file"), "safe 中文");
    writeFileSync(join(outside, "file"), "private fixture");
    symlinkSync(join(outside, "file"), join(root, "escape"));
    symlinkSync(outside, join(root, "escape-dir"));
    expect(await outputFile(root, "escape")).toBeNull();
    expect(await outputFile(root, "escape-dir/file")).toBeNull();
    expect(await outputFile(root, "sub")).toBeNull();
    const file = await outputFile(root, "sub/file");
    expect(file?.size).toBe(Buffer.byteLength("safe 中文"));
    renameSync(join(root, "sub"), join(root, "moved"));
    symlinkSync(outside, join(root, "sub"));
    expect(await new Response(file?.body).text()).toBe("safe 中文");
    expect(await outputFile(root, "sub/file")).toBeNull();
  });

  it.each(["complete", "cancel", "abort"])(
    "closes output and log descriptors on %s",
    async (action) => {
      for (const kind of ["output", "log", "redacted"]) {
        const name = `close-${kind}-${action}`;
        const file = join(dir, name);
        writeFileSync(file, action === "complete" ? "data" : Buffer.alloc(1024 * 1024));
        const openCount = () =>
          readdirSync("/proc/self/fd").filter((fd) => {
            try {
              return readlinkSync(`/proc/self/fd/${fd}`) === file;
            } catch {
              return false;
            }
          }).length;
        const abort = new AbortController();
        const result =
          kind === "output"
            ? await outputFile(dir, name, abort.signal)
            : await logFile(file, abort.signal, kind === "redacted" ? new Redactor([]) : undefined);
        expect(result).not.toBeNull();
        if (action === "complete") expect(await new Response(result?.body).text()).toBe("data");
        else if (action === "cancel") await result?.body.cancel();
        else {
          abort.abort();
          await expect(new Response(result?.body).text()).rejects.toThrow();
        }
        await expect.poll(openCount).toBe(0);
      }
    },
  );

  it("serves nothing for a request aborted before the file is opened", async () => {
    writeFileSync(join(dir, "aborted-early"), Buffer.alloc(1024));
    const abort = new AbortController();
    abort.abort();
    const errors: unknown[] = [];
    const onError = (e: unknown) => errors.push(e);
    process.on("uncaughtException", onError);
    try {
      expect(await outputFile(dir, "aborted-early", abort.signal)).toBeNull();
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off("uncaughtException", onError);
    }
    expect(errors).toEqual([]);
  });
});
