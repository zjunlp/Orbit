import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { type GpuProcess, type NodeInfo, SshHost } from "../contracts/index.ts";
import { parseComputeApps } from "../resources/gpu-procs.ts";
import {
  CpuMeter,
  classifyGpus,
  parseGpuCsv,
  parseMeminfo,
  parseProcStat,
} from "../resources/probe.ts";

export function sshArgs(host: string, forward?: string): string[] {
  return [
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "UpdateHostKeys=no",
    "-o",
    "ForwardAgent=no",
    "-o",
    "ForwardX11=no",
    "-o",
    "ConnectTimeout=6",
    "-o",
    "ServerAliveInterval=10",
    "-o",
    "ServerAliveCountMax=2",
    "-o",
    "ControlPath=none",
    ...(forward
      ? ["-o", "ExitOnForwardFailure=yes", "-L", forward]
      : ["-o", "ClearAllForwardings=yes"]),
    "--",
    SshHost.parse(host),
  ];
}

export function sshFailure(stderr: string): Error {
  const reason = /host key verification|identification has changed/i.test(stderr)
    ? "verify the SSH host key first"
    : /permission denied/i.test(stderr)
      ? "non-interactive SSH authentication failed"
      : /resolve hostname/i.test(stderr)
        ? "unknown SSH host"
        : /timed out/i.test(stderr)
          ? "SSH timed out"
          : "SSH command failed";
  return new Error(reason);
}

export function ssh(host: string, command: string, timeout = 12000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "ssh",
      [...sshArgs(host), command],
      { timeout, maxBuffer: 2 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (error) reject(error.killed ? new Error("SSH timed out") : sshFailure(stderr));
        else resolve(stdout);
      },
    );
    child.stdin?.end();
  });
}

export interface Observation {
  info: NodeInfo;
  machine: string;
  arch: string;
  docker: boolean;
  gpuRuntime: boolean;
}

// Never collect command arguments or environment from other processes.
const PROBE = `export LC_ALL=C
while IFS= read -r mode; do
(
echo ORBIT_RESOURCE_1
hostname
uname -m
nproc
cut -d' ' -f1 /proc/loadavg
head -1 /proc/stat
awk '/^MemTotal:|^MemAvailable:/' /proc/meminfo
df -Pk "$HOME" | awk 'END {print $2, $4}'
echo ORBIT_GPU
nvidia-smi --query-gpu=index,uuid,name,memory.total,memory.used,utilization.gpu --format=csv,noheader,nounits 2>/dev/null || echo ORBIT_NO_GPU
echo ORBIT_APPS
apps=$(nvidia-smi --query-compute-apps=gpu_uuid,pid,used_memory --format=csv,noheader,nounits 2>/dev/null) || apps=''
echo "$apps"
echo ORBIT_PROCESSES
printf '%s\\n' "$apps" | awk -F, '$2 ~ /^ *[0-9]+ *$/ {print $2}' | xargs -r ps -o pid=,user=,comm= -p 2>/dev/null
echo ORBIT_DOCKER
if [ "$mode" = observe ]; then echo skipped
elif command -v docker >/dev/null; then
  timeout 5 docker info --format '{{json .Runtimes}}' 2>/dev/null || echo unavailable
else echo missing; fi
echo ORBIT_END
) </dev/null
done`;

export function parseObservation(host: string, output: string, meter: CpuMeter): Observation {
  const sections = output
    .replaceAll("\r", "")
    .split(/^ORBIT_(?:RESOURCE_1|GPU|APPS|PROCESSES|DOCKER|END)$/m);
  const [machine, arch, countText, load, stat, mem1, mem2, disk] = (sections[1] ?? "")
    .trim()
    .split("\n");
  const [blocks, free] = (disk ?? "").split(/\s+/).map(Number);
  const count = Number(countText),
    load1 = Number(load);
  const memory = parseMeminfo([mem1, mem2].join("\n"));
  if (
    sections.length !== 7 ||
    !machine ||
    !arch ||
    !stat ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    !Number.isFinite(load1) ||
    !memory.totalGB ||
    !blocks ||
    free === undefined ||
    !Number.isFinite(free)
  )
    throw new Error("Incomplete SSH resource report (Linux /proc and core utilities required)");
  const described = new Map<number, GpuProcess>();
  for (const line of (sections[4] ?? "").split("\n")) {
    const m = /^\s*(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (m)
      described.set(Number(m[1]), {
        pid: Number(m[1]),
        user: m[2] ?? null,
        command: m[3]?.slice(0, 80) ?? null,
        memMiB: 0,
        startedAt: null,
        container: null,
        runId: null,
      });
  }
  const gpu = sections[2]?.trim();
  const runtime = sections[5]?.trim() ?? "";
  const docker = runtime.startsWith("{");
  const info: NodeInfo = {
    name: host,
    version: "SSH",
    protocol: 0,
    profiles: [],
    leases: [],
    datasets: [],
    queued: 0,
    resources: {
      node: host,
      probedAt: new Date().toISOString(),
      memory,
      devices: [],
      disk: {
        path: "~",
        totalGB: Math.round((blocks / 1024 ** 2) * 10) / 10,
        freeGB: Math.round((free / 1024 ** 2) * 10) / 10,
      },
      cpu: { count, load1, busy: meter.sample(parseProcStat(stat), count, load1) },
      gpus: [],
      gpuError: null,
    },
  };
  try {
    if (!gpu || gpu.includes("ORBIT_NO_GPU")) throw new Error();
    info.resources.gpus = classifyGpus(
      parseGpuCsv(gpu),
      parseComputeApps(sections[3] ?? ""),
      described,
    );
  } catch {
    info.resources.gpuError = "nvidia-smi unavailable or invalid GPU report";
  }
  return { info, machine, arch, docker, gpuRuntime: docker && /"nvidia"/.test(runtime) };
}

/** One SSH login per observer. A heartbeat requests exactly one report, even after a long pause. */
export class SshObserver {
  private readonly host: string;
  private readonly meter = new CpuMeter();
  private child?: ChildProcessWithoutNullStreams;
  private pending?: (error?: Error) => void;
  private output = "";

  constructor(host: string) {
    this.host = host;
  }

  close() {
    const child = this.child;
    this.child = undefined;
    child?.stdin.end();
    child?.kill();
    this.pending?.(new Error("SSH monitoring stopped"));
  }

  private connect() {
    const child = spawn("ssh", [...sshArgs(this.host), PROBE]);
    this.child = child;
    let diagnostic = "";
    const fail = () => {
      if (this.child !== child) return;
      this.pending?.(sshFailure(diagnostic));
      this.close();
    };
    child.once("close", fail);
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      diagnostic = (diagnostic + chunk).slice(-4096);
    });
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      if (this.child !== child || !this.pending) return;
      this.output += chunk;
      if (this.output.length > 2 * 1024 * 1024) this.pending(new Error("SSH report too large"));
      else if (this.output.endsWith("\nORBIT_END\n")) this.pending();
    });
    return child;
  }

  async read(observeOnly: boolean): Promise<Observation> {
    if (this.pending) throw new Error("SSH report already in progress");
    const child = this.child ?? this.connect();
    try {
      const report = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => this.pending?.(new Error("SSH timed out")), 12000);
        this.pending = (error) => {
          clearTimeout(timer);
          this.pending = undefined;
          if (error) reject(error);
          else resolve(this.output);
          this.output = "";
        };
        child.stdin.write(observeOnly ? "observe\n" : "check\n");
      });
      return parseObservation(this.host, report, this.meter);
    } catch (error) {
      this.close();
      throw error;
    }
  }
}
