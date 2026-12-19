import { cp, lstat, mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import type { InputPin, Run, RunSpecInput } from "../contracts/index.ts";
import { pinInput } from "../lib/input-pins.ts";
import { PATH_DIGEST_MAX_BYTES } from "../lib/path-digest.ts";

export function retainedSolveDigest(run: Run): string | undefined {
  if (run.recordSync === "complete" && run.remoteOutput && "digest" in run.remoteOutput)
    return run.remoteOutput.digest;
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
  let root: string | undefined;
  try {
    const budget = { entries: 0, bytes: PATH_DIGEST_MAX_BYTES - 128 * 1024 ** 2 };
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
      approved.push(await pinInput(source, budget, { rejectHardLinks: true }));
    }
    await mkdir(staging, { recursive: true, mode: 0o700 });
    if ((await realpath(staging)) !== staging) return;
    // A manifest may mount the entire trial directory. Assemble outside it before installing.
    root = await mkdtemp(join(dirname(staging), "portable-"));
    for (const [i, pin] of approved.entries()) {
      const source = join(root, String(i));
      await cp(pin.path, source, {
        recursive: true,
        verbatimSymlinks: true,
        filter: async (file) => {
          const st = await lstat(file);
          if (!st.isDirectory() && (!st.isFile() || st.nlink !== 1))
            throw new Error("local-only solve mount");
          return true;
        },
      });
      if ((await pinInput(source)).digest !== pin.digest) throw new Error("solve mount changed");
    }
    const dest = join(staging, basename(root));
    await rename(root, dest);
    root = dest;
    const frozen = await pinInput(dest);
    spec.mounts = mounts.map((mount, i) => ({
      ...mount,
      source: join(frozen.path, String(i)),
      mode: "ro",
    }));
    spec.inputPins = [...(spec.inputPins ?? []), frozen];
    return frozen;
  } catch {
    // Non-portable mounts keep their original paths and admission checks on the primary.
    if (root) await rm(root, { recursive: true, force: true });
    return;
  }
}
