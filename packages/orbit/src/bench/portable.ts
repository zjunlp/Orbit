import { cp, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import type { InputPin, Run, RunSpecInput } from "../contracts/index.ts";
import { contentDigest } from "../lib/content-digest.ts";
import { pinInput } from "../lib/input-pins.ts";
import { ensurePrivateDir } from "../lib/safe-fs.ts";

export function retainedSolveDigest(run: Run): string | undefined {
  if (run.recordSync === "complete" && run.remoteOutput && "digest" in run.remoteOutput)
    return run.remoteOutput.digest;
}

/** A manifest can mount all of staging. Never put a generated copy back into that mount. */
export function solveInputsDirectory(staging: string): string {
  return join(dirname(staging), `.inputs-${basename(staging)}`);
}

async function verifyCopy(root: string, pins: InputPin[]): Promise<void> {
  if (!(await lstat(root)).isDirectory() || (await readdir(root)).length !== pins.length)
    throw new Error("unexpected solve inputs");
  for (const [i, pin] of pins.entries()) {
    const copy = await pinInput(join(root, String(i)), undefined, { rejectHardLinks: true });
    if (copy.digest !== pin.digest) throw new Error("solve mount changed");
  }
}

/** Only the inputs visible to this solve travel. Dataset and grader pins stay on the primary. */
export async function stageSolveInputs(
  spec: RunSpecInput,
  staging: string,
  adapter: string,
): Promise<InputPin | undefined> {
  if (
    !spec.image ||
    spec.project ||
    spec.backend === "process" ||
    spec.services?.length ||
    spec.checkpoint ||
    spec.after ||
    spec.auth ||
    spec.passEnv?.length ||
    spec.hostNetwork ||
    spec.agentBundle ||
    spec.resources?.node
  )
    return;
  const mounts = spec.mounts ?? [];
  const approved: InputPin[] = [];
  let temporary: string | undefined;
  try {
    const budget = { entries: 0, bytes: 0 };
    for (const { source, mode } of mounts) {
      if (!source || mode === "rw" || resolve(source) !== source) return;
      const rel = relative(staging, source);
      const staged = rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
      const script =
        isAbsolute(adapter) &&
        dirname(adapter) === dirname(source) &&
        [".py", ".js", ".mjs", ".sh"].includes(extname(source)) &&
        spec.inputPins?.some((p) => p.path === source) &&
        (await lstat(source)).isFile();
      if ((!staged && !script) || (await realpath(source)) !== source) return;
      approved.push(
        await pinInput(source, budget, { rejectHardLinks: true, maxBytes: 128 * 1024 ** 2 }),
      );
    }
    await mkdir(staging, { recursive: true, mode: 0o700 });
    if ((await realpath(staging)) !== staging) return;
    const parent = solveInputsDirectory(staging);
    ensurePrivateDir(parent);
    const key = contentDigest(approved.map((pin) => pin.digest)).slice("sha256:".length);
    const dest = join(parent, key);
    const existing = await lstat(dest).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!existing) {
      temporary = await mkdtemp(join(parent, ".staging-"));
      for (const [i, pin] of approved.entries()) {
        await cp(pin.path, join(temporary, String(i)), {
          recursive: true,
          verbatimSymlinks: true,
          filter: async (file) => {
            const st = await lstat(file);
            if (!st.isDirectory() && (!st.isFile() || st.nlink !== 1))
              throw new Error("local-only solve mount");
            return true;
          },
        });
      }
      await verifyCopy(temporary, approved);
      try {
        await rename(temporary, dest);
        temporary = undefined;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
      }
    }
    // A retry or a concurrent attempt can reuse the winner only after checking its actual bytes.
    if (existing || temporary) await verifyCopy(dest, approved);
    const frozen = await pinInput(dest, undefined, { rejectHardLinks: true });
    spec.mounts = mounts.map((mount, i) => ({
      ...mount,
      source: join(frozen.path, String(i)),
      mode: "ro",
    }));
    spec.inputPins = [...(spec.inputPins ?? []), frozen];
    return frozen;
  } catch {
    // Non-portable mounts keep their original paths and admission checks on the primary.
    return;
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true });
  }
}
