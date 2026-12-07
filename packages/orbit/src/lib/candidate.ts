import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { inspectBundle } from "./bundle.ts";
import { realDirs } from "./safe-fs.ts";

/** Stable portable content identity shared with the Python evaluation SDK. */
export function inspectCandidate(source: string, copyTo?: string, expectedDigest?: string) {
  const captured: { file: string; body: Buffer; mode: number }[] = [];
  inspectBundle(source, (file, body, mode) => captured.push({ file, body, mode }), {
    rejectLinks: true,
    confined: true,
    ignore: (path) =>
      path.split("/").some((part) => part === ".git" || part === "__pycache__") ||
      path.endsWith(".pyc"),
  });
  if (!captured.length) throw new Error("candidate source is empty");
  captured.sort((a, b) => Buffer.compare(Buffer.from(a.file), Buffer.from(b.file)));
  const entries = captured.map(({ file, body }) => [
    file,
    createHash("sha256").update(body).digest("hex"),
  ]);
  const digest = `sha256:${createHash("sha256").update(JSON.stringify(entries)).digest("hex")}`;
  if (expectedDigest && expectedDigest !== digest)
    throw new Error(`candidate source digest changed: expected ${expectedDigest}, got ${digest}`);
  if (copyTo) {
    mkdirSync(copyTo, { recursive: true });
    for (const { file, body, mode } of captured) {
      const target = join(copyTo, file);
      realDirs(copyTo, dirname(target));
      writeFileSync(target, body, { flag: "wx", mode: mode & 0o777 });
      chmodSync(target, mode & 0o777);
    }
  }
  return digest;
}
