import { fchmodSync, fstatSync, mkdtempSync, renameSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Run } from "../contracts/index.ts";
import { StorageUnavailable, UserError } from "../lib/errors.ts";
import { pinInput } from "../lib/input-pins.ts";
import { discardStaging, holdDirectory } from "../lib/safe-fs.ts";
import { isBundleHash, receiveBundle } from "../workspace/bundle.ts";
import { type NodeClient, NodeError } from "./client.ts";

/** Only output/ is exported. No account files, parent directories, links or special files. */
export async function inspectSolveOutput(path: string) {
  if (!(await lstat(path)).isDirectory()) throw new Error("not a solve output directory");
  // An alias outside output/ becomes an ordinary file in tar, so check before packing as well.
  return pinInput(path, undefined, {
    maxEntries: 8192,
    maxBytes: 128 * 1024 ** 2,
    rejectHardLinks: true,
  });
}

// Only classify errors from the incoming archive. A failed local check must keep sync pending.
function rejectedArchive(error: unknown): null {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (
    error instanceof UserError ||
    error instanceof TypeError ||
    error instanceof DOMException ||
    (code && !code.startsWith("Z_"))
  )
    throw error;
  return null;
}

/** Finish the mirror only after atomic installation. An interrupted transfer can retry. */
export async function retainSolveOutput(
  client: NodeClient,
  id: string,
  output: string,
  checkParent: () => void,
): Promise<NonNullable<Run["remoteOutput"]>> {
  const invalid = { error: "remote solve output missing, unsafe, oversized or corrupt" };
  using scope = new DisposableStack();
  checkParent();
  let verifyOutput = holdDirectory(scope, output, true);
  function checkOutput() {
    checkParent();
    verifyOutput();
  }
  let response: Response;
  try {
    response = await client.request(`/runs/${encodeURIComponent(id)}/solve-output`, {
      timeoutMs: 120_000,
    });
  } catch (error) {
    if (error instanceof NodeError && error.status === 422) {
      checkOutput();
      return invalid;
    }
    throw error;
  }
  const hash = response.headers.get("x-orbit-tree");
  if (!response.ok || !hash || !isBundleHash(hash) || !response.body) {
    await response.body?.cancel().catch(() => {});
    checkOutput();
    return invalid;
  }
  let tmp: string;
  let verifyStaging: ReturnType<typeof holdDirectory>;
  try {
    checkOutput();
    tmp = mkdtempSync(join(dirname(output), ".solve-"));
    verifyStaging = holdDirectory(scope, tmp);
  } catch (error) {
    await response.body.cancel().catch(() => {});
    throw error;
  }
  let verifyCandidate: (() => void) | undefined;
  function checkStaging() {
    checkParent();
    verifyStaging();
    verifyCandidate?.();
  }
  try {
    // Allow archive headers in addition to the bounded file bytes.
    const received = await receiveBundle(tmp, hash, response.body, 160 * 1024 ** 2).catch(
      rejectedArchive,
    );
    if (!received) return invalid;
    checkStaging();
    const candidate = holdDirectory(scope, received);
    verifyCandidate = candidate;
    const pin = await inspectSolveOutput(received).catch(rejectedArchive);
    if (!pin) return invalid;
    checkOutput();
    checkStaging();
    const held = candidate();
    if (!held) throw new StorageUnavailable("Missing staged solve output");
    // Moving a directory across parents updates its .. entry and requires owner write access.
    const mode = fstatSync(held.fd).mode & 0o7777;
    const readOnly = !(mode & 0o200);
    if (readOnly) fchmodSync(held.fd, mode | 0o200);
    try {
      renameSync(received, output);
      verifyOutput = () => candidate(output);
      verifyCandidate = undefined;
    } catch (error) {
      // A previous daemon may have installed this exact tree just before committing the receipt.
      if (!["ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? ""))
        throw error;
      if ((await inspectSolveOutput(output)).digest !== pin.digest)
        throw new StorageUnavailable(`${id}: local solve output conflicts with worker output`);
    } finally {
      if (readOnly) fchmodSync(held.fd, mode);
    }
    return { digest: pin.digest };
  } finally {
    checkStaging();
    await discardStaging(tmp, () => {
      checkParent();
      return verifyStaging();
    });
    checkOutput();
  }
}
