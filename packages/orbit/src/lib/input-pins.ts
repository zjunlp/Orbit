import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { contentDigest, fileSha256 } from "./content-digest.ts";

import { PATH_DIGEST_MAX_BYTES, PATH_DIGEST_MAX_FILES } from "./path-digest.ts";

const cached = new Map<string, { stamp: string; digest: string }>();

/** Hash declared local inputs without buffering a dataset or following links outside it. */
export async function pinInput(
  path: string,
  budget = { entries: 0, bytes: 0 },
  options: { rejectHardLinks?: boolean } = {},
) {
  const entries: [string, string, number][] = [];
  async function visit(file: string, relative: string) {
    const stat = await lstat(file, { bigint: true });
    budget.bytes += stat.isFile() ? Number(stat.size) : 0;
    if (++budget.entries > PATH_DIGEST_MAX_FILES || budget.bytes > PATH_DIGEST_MAX_BYTES)
      throw new Error("declared inputs exceed the content review limit");
    if (stat.isDirectory()) {
      entries.push([relative, "directory", 0]);
      for (const name of (await readdir(file)).sort())
        await visit(join(file, name), relative ? `${relative}/${name}` : name);
      return;
    }
    if (!stat.isFile()) throw new Error("input contains a symbolic link or special file");
    if (options.rejectHardLinks && stat.nlink !== 1n) throw new Error("input contains a hard link");
    const stamp = [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":");
    const old = cached.get(file);
    let digest = old?.stamp === stamp ? old.digest : undefined;
    if (!digest) {
      digest = await fileSha256(file);
      const after = await lstat(file, { bigint: true });
      if (stat.ino !== after.ino || stat.ctimeNs !== after.ctimeNs || stat.dev !== after.dev)
        throw new Error("input changed while reading");
      if (cached.size >= 100000) cached.clear();
      cached.set(file, { stamp, digest });
    }
    entries.push([relative, digest, Number(stat.mode & 0o111n)]);
  }
  await visit(path, "");
  return { path, digest: contentDigest(entries) };
}

export async function verifyInputs(
  pins?: readonly Awaited<ReturnType<typeof pinInput>>[],
): Promise<void> {
  const budget = { entries: 0, bytes: 0 };
  for (const pin of pins ?? []) {
    const actual = await pinInput(pin.path, budget).catch(() => null);
    if (actual?.digest !== pin.digest)
      throw new Error(
        "input content changed since submission or is unavailable; review before retrying",
      );
  }
}
