import { spawn } from "node:child_process";
import { closeSync, lstatSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { StorageUnavailable } from "../../lib/errors.ts";
import { holdDirectory, openPrivateAppend } from "../../lib/safe-fs.ts";

const MAX_LISTING = 64 * 1024 * 1024;

/** Only a confirmed mismatch invalidates the partial file. A verification I/O error can recover. */
export class DownloadMismatch extends Error {}

function curl(args: string[], token?: string, output?: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let error = "";
    const child = spawn(
      "curl",
      [
        "--fail",
        "--silent",
        "--show-error",
        "--location",
        "--retry",
        "3",
        "--connect-timeout",
        "30",
        "--globoff",
        ...(token ? ["--header", "@-"] : []),
        ...args,
      ],
      {
        stdio: [
          token ? "pipe" : "ignore",
          output === undefined ? "pipe" : "ignore",
          "pipe",
          output ?? "ignore",
        ],
      },
    );
    child.on("error", (e) => reject(new Error(`curl could not start: ${e.message}`)));
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_LISTING) child.kill();
      else chunks.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      error = (error + chunk.toString()).slice(-4096);
    });
    child.on("close", (code) => {
      if (size > MAX_LISTING) reject(new Error("Download listing exceeds 64 MiB"));
      else if (code !== 0) reject(new Error(error.trim() || `curl exited with ${code}`));
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
    // The token stays off the command line. An early curl exit can close stdin.
    child.stdin?.on("error", () => {});
    child.stdin?.end(token ? `Authorization: Bearer ${token}\n` : undefined);
  });
}

export function downloadListing(url: string, token?: string) {
  return curl([url], token);
}

/** Let curl resume on the checked file even if the path changes while the server responds. */
export async function downloadFile(
  url: string,
  file: string,
  opts: {
    resume: boolean;
    token?: string;
    verify: (path: string) => Promise<void>;
    publish?: string;
  },
): Promise<void> {
  using scope = new DisposableStack();
  const checkParent = holdDirectory(scope, dirname(file));
  const creating = !lstatSync(file, { throwIfNoEntry: false });
  const { fd, stat } = openPrivateAppend(file, creating ? "create" : "existing");
  scope.defer(() => closeSync(fd));
  const current = () => {
    checkParent();
    const st = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (st?.dev !== stat.dev || st.ino !== stat.ino || st.nlink !== 1n)
      throw new StorageUnavailable(`${file}: download file changed during transfer`);
    return st;
  };
  try {
    await curl(
      [
        ...(opts.resume && stat.size ? ["--continue-at", "-"] : []),
        "--output",
        "/proc/self/fd/3",
        url,
      ],
      opts.token,
      fd,
    );
  } catch (error) {
    if (creating && !current().size) rmSync(file);
    throw error;
  }
  const written = current();
  const check = () => {
    const st = current();
    if (st.size !== written.size || st.mtimeNs !== written.mtimeNs)
      throw new StorageUnavailable(`${file}: download file changed during verification`);
  };
  try {
    await opts.verify(`/proc/self/fd/${fd}`);
  } catch (error) {
    if (error instanceof DownloadMismatch) {
      check();
      rmSync(file);
    }
    throw error;
  }
  check();
  if (opts.publish) {
    if (lstatSync(opts.publish, { throwIfNoEntry: false }))
      throw new StorageUnavailable(`${opts.publish}: destination appeared during download`);
    renameSync(file, opts.publish);
  }
}
