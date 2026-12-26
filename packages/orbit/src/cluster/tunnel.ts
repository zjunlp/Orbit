import { spawn } from "node:child_process";
import { createReadStream, lstatSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { SshHost, WorkerSession } from "../contracts/index.ts";
import { fileSha256 } from "../lib/content-digest.ts";
import { packageLayout } from "../lib/package.ts";
import { NodeClient } from "./client.ts";
import { ssh, sshArgs } from "./ssh.ts";

export interface WorkerLink {
  client: NodeClient;
  close: () => void;
}

const ROOT = '"$HOME/.cache/orbit/worker"';

export async function cacheWorkerFile(
  host: string,
  path: string,
  kind: "node" | "worker.mjs",
): Promise<string> {
  const hash = await fileSha256(path);
  const name = `${hash}-${kind}`;
  const file = `${ROOT}/${name}`;
  const guard = `valid_cache() {
  case "$HOME" in /*) ;; *) return 1 ;; esac
  for dir in "$HOME/.cache/orbit" ${ROOT}; do
    [ ! -L "$dir" ] && { [ ! -e "$dir" ] || [ -d "$dir" ]; } || return 1
  done
  [ ! -L ${file} ] && { [ ! -e ${file} ] || [ -f ${file} ]; }
}`;
  const probe = `${guard}
if ! valid_cache; then echo conflict
elif [ ${kind === "node" ? "-x" : "-r"} ${file} ] && [ "$(sha256sum < ${file} | cut -d ' ' -f1)" = ${hash} ]; then echo present
else echo absent
fi`;
  const status = (await ssh(host, probe)).trim().split("\n").at(-1);
  if (status === "present") return file;
  if (status !== "absent")
    throw new Error(
      `Check the remote HOME and ~/.cache/orbit/worker/${name}. Expected real directories and a regular cache file without links.`,
    );
  // Anchor the temporary name and its cleanup to the same directory even if it moves.
  const script = `set -eu
umask 077
${guard}
valid_cache
mkdir -p ${ROOT}
cd ${ROOT}
tmp=$(mktemp ./upload.XXXXXXXX)
trap 'rm -f "$tmp"' EXIT
cat > "$tmp"
test "$(sha256sum "$tmp" | cut -d ' ' -f1)" = ${hash}
chmod 700 "$tmp"
valid_cache
test . -ef ${ROOT}
mv -fT "$tmp" ${name}`;
  const child = spawn("ssh", [...sshArgs(host), script], {
    stdio: ["pipe", "ignore", "ignore"],
    timeout: 180000,
  });
  const result = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) =>
      code === 0 ? resolve() : reject(new Error("Worker upload failed")),
    );
  });
  await Promise.all([pipeline(createReadStream(path), child.stdin), result]).catch(() => {
    throw new Error("Cannot cache worker runtime over SSH");
  });
  return file;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

export function workerEntry(moduleFile?: string): string {
  const { dist } = packageLayout(moduleFile);
  const entry = join(dist, "worker.mjs");
  try {
    if (!lstatSync(dist).isDirectory()) throw new Error("Expected a build directory");
    const worker = lstatSync(entry);
    if (!worker.isFile() || !worker.size) throw new Error("Expected a built worker");
    return entry;
  } catch (cause) {
    throw new Error(`Worker is missing or incomplete at ${entry}. Rebuild or reinstall Orbit.`, {
      cause,
    });
  }
}

export async function openWorker(host: string, arch: string): Promise<WorkerLink> {
  SshHost.parse(host);
  const entry = workerEntry();
  const system = (
    await ssh(
      host,
      `node -e 'const [major,minor]=process.versions.node.split(".").map(Number); if(major===24&&minor>=18)console.log("compatible")' 2>/dev/null || true`,
    )
  )
    .trim()
    .endsWith("compatible");
  if (
    !system &&
    (process.platform !== "linux" ||
      arch !== ({ x64: "x86_64", arm64: "aarch64" } as Record<string, string>)[process.arch])
  )
    throw new Error("Install Node 24.18+ (24.x) on this server");
  const node = system ? "node" : await cacheWorkerFile(host, process.execPath, "node");
  const worker = await cacheWorkerFile(host, entry, "worker.mjs");
  const response = await ssh(host, `ORBIT_NODE=${host} ${node} ${worker} __worker`, 30000).catch(
    () => {
      throw new Error(
        "Worker failed to start. Check the remote Orbit version, daemon log and Node runtime.",
      );
    },
  );
  let session: WorkerSession;
  try {
    session = WorkerSession.parse(JSON.parse(response.trim().split("\n").at(-1) ?? ""));
  } catch {
    throw new Error("Invalid SSH worker handshake");
  }
  const port = await freePort();
  const forward = `127.0.0.1:${port}:127.0.0.1:${session.port}`;
  const proc = spawn(
    "ssh",
    [...sshArgs(host, forward), "echo ORBIT_FORWARD_READY; cat >/dev/null"],
    { stdio: ["pipe", "pipe", "ignore"] },
  );
  const close = () => {
    proc.stdin.end();
    proc.kill();
  };
  await new Promise<void>((resolve, reject) => {
    const fail = () => reject(new Error("SSH port forwarding unavailable"));
    const timer = setTimeout(fail, 12000);
    const clear = () => clearTimeout(timer);
    proc.once("error", fail);
    proc.once("close", () => {
      clear();
      fail();
    });
    proc.stdout.on("data", (chunk) => {
      if (chunk.toString().includes("ORBIT_FORWARD_READY")) {
        clear();
        resolve();
      }
    });
  }).catch((err) => {
    close();
    throw err;
  });
  return { client: new NodeClient(`http://127.0.0.1:${port}`, session.token), close };
}
