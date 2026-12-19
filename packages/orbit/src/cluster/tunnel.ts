import { spawn } from "node:child_process";
import { createReadStream, existsSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { SshHost, WorkerSession } from "../contracts/index.ts";
import { fileSha256 } from "../lib/content-digest.ts";
import { NodeClient } from "./client.ts";
import { ssh, sshArgs } from "./ssh.ts";

export interface WorkerLink {
  client: NodeClient;
  close: () => void;
}

const ROOT = '"$HOME/.cache/orbit/worker"';

async function cache(host: string, path: string, kind: "node" | "worker.mjs"): Promise<string> {
  const hash = await fileSha256(path);
  const file = `${ROOT}/${hash}-${kind}`;
  const check = `test "$(sha256sum ${file} 2>/dev/null | cut -d " " -f1)" = ${hash}`;
  if ((await ssh(host, `${check} && echo present || echo absent`)).trim().endsWith("present"))
    return file;
  const script = `set -eu
umask 077
mkdir -p ${ROOT}
tmp=$(mktemp ${ROOT}/upload.XXXXXXXX)
trap 'rm -f "$tmp"' EXIT
cat > "$tmp"
test "$(sha256sum "$tmp" | cut -d ' ' -f1)" = ${hash}
chmod 700 "$tmp"
mv -f "$tmp" ${file}`;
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

export async function openWorker(host: string, arch: string): Promise<WorkerLink> {
  SshHost.parse(host);
  const entry = [
    join(import.meta.dirname, "worker.mjs"),
    join(import.meta.dirname, "../../dist/worker.mjs"),
  ].find((p) => existsSync(p));
  if (!entry) throw new Error("Build Orbit before adding execution servers");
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
  const node = system ? "node" : await cache(host, process.execPath, "node");
  const worker = await cache(host, entry, "worker.mjs");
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
