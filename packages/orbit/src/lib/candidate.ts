import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { inspectBundle } from "./bundle.ts";
import { contentDigest } from "./content-digest.ts";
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
  const entries = captured.map(({ file, body, mode }) => [
    file,
    createHash("sha256").update(body).digest("hex"),
    mode & 0o111,
  ]);
  const digest = contentDigest(["orbit.candidate-source/2", entries]);
  if (expectedDigest && expectedDigest !== digest) {
    if (expectedDigest === contentDigest(entries.map(([file, hash]) => [file, hash])))
      throw new Error(
        "legacy candidate digest lacks executable bits. Review file permissions and regenerate the digest with the updated SDK.",
      );
    throw new Error(`candidate source digest changed: expected ${expectedDigest}, got ${digest}`);
  }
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
