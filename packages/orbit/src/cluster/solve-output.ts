import { lstat, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Run } from "../contracts/index.ts";
import { pinInput } from "../lib/input-pins.ts";
import { PATH_DIGEST_MAX_BYTES, PATH_DIGEST_MAX_FILES } from "../lib/path-digest.ts";
import { isBundleHash, receiveBundle } from "../workspace/bundle.ts";
import { type NodeClient, NodeError } from "./client.ts";

/** Only output/ is exported. No account files, parent directories, links or special files. */
export async function inspectSolveOutput(path: string) {
  if (!(await lstat(path)).isDirectory()) throw new Error("not a solve output directory");
  // An alias outside output/ becomes an ordinary file in tar, so check before packing as well.
  return pinInput(
    path,
    {
      entries: PATH_DIGEST_MAX_FILES - 8192,
      bytes: PATH_DIGEST_MAX_BYTES - 128 * 1024 ** 2,
    },
    { rejectHardLinks: true },
  );
}

/** Finish the mirror only after atomic installation. An interrupted transfer can retry. */
export async function retainSolveOutput(
  client: NodeClient,
  id: string,
  output: string,
): Promise<NonNullable<Run["remoteOutput"]>> {
  const invalid = { error: "remote solve output missing, unsafe, oversized or corrupt" };
  let response: Response;
  try {
    response = await client.request(`/runs/${encodeURIComponent(id)}/solve-output`, {
      timeoutMs: 120_000,
    });
  } catch (error) {
    if (error instanceof NodeError && error.status === 422) return invalid;
    throw error;
  }
  const hash = response.headers.get("x-orbit-tree");
  if (!response.ok || !hash || !isBundleHash(hash) || !response.body) {
    await response.body?.cancel();
    return invalid;
  }
  const tmp = await mkdtemp(join(dirname(output), ".solve-"));
  try {
    // Allow archive headers in addition to the bounded file bytes.
    const received = await receiveBundle(tmp, hash, response.body, 160 * 1024 ** 2);
    const { digest } = await inspectSolveOutput(received);
    try {
      await rename(received, output);
    } catch (error) {
      // A previous daemon may have installed this exact tree just before committing the receipt.
      if (!["ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? ""))
        throw error;
      if ((await inspectSolveOutput(output)).digest !== digest) return invalid;
    }
    return { digest };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (
      error instanceof TypeError ||
      error instanceof DOMException ||
      (code && !code.startsWith("Z_"))
    )
      throw error;
    return invalid;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
