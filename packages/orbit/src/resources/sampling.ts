import { readFile } from "node:fs/promises";
import { parseIoPressure, readGateway } from "./pressure.ts";
import { filterGpus, parseGpuCsv, parseMeminfo, parseProcStat, queryGpuCards } from "./probe.ts";

type Reading = Record<string, number>;
type Disks = Map<string, { read: number; write: number }>;

// Linux diskstats counts 512-byte sectors. Use whole physical disks only, excluding partitions and stacked devices.
function disks(text: string): Disks {
  const out: Disks = new Map();
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (!/^(?:[sh]d[a-z]+|nvme\d+n\d+|mmcblk\d+)$/.test(fields[2] ?? "")) continue;
    const read = Number(fields[5]);
    const write = Number(fields[9]);
    if (![read, write].every((v) => Number.isSafeInteger(v) && v >= 0)) return new Map();
    out.set(fields.slice(0, 3).join(":"), { read, write });
  }
  return out;
}

function diskBytes(before: Disks, after: Disks): Reading {
  if (!before.size || before.size !== after.size) return {};
  let readBytes = 0;
  let writeBytes = 0;
  for (const [id, { read, write }] of after) {
    const prior = before.get(id);
    if (!prior || read < prior.read || write < prior.write) return {};
    readBytes += (read - prior.read) * 512;
    writeBytes += (write - prior.write) * 512;
  }
  return { readBytes, writeBytes };
}

const proc = (name: string) => readFile(`/proc/${name}`, "utf8").catch(() => "");

async function cardMetrics(gpus: string[] | null): Promise<Reading> {
  const out: Reading = {};
  const result = await queryGpuCards(3000);
  if (result.code !== 0) return out;
  for (const card of filterGpus(parseGpuCsv(result.stdout), gpus)) {
    const prefix = `gpu${card.index}`;
    if (card.memoryReliable) out[`${prefix}MemUsedMiB`] = card.memUsedMiB;
    if (card.utilPct !== null && card.utilPct >= 0 && card.utilPct <= 100)
      out[`${prefix}UtilPct`] = card.utilPct;
  }
  return out;
}

/** Keep raw interval deltas separate from the smoothed CPU meter used for admission. */
export function createNodeSampler(gpus: string[] | null, inferenceFile?: string) {
  let previousCpu: ReturnType<typeof parseProcStat> = null;
  let previousDisks: Disks = new Map();
  return {
    async host(): Promise<Reading> {
      const [stat, memory, diskstats, pressure] = await Promise.all([
        proc("stat"),
        proc("meminfo"),
        proc("diskstats"),
        proc("pressure/io"),
      ]);
      const cpu = parseProcStat(stat);
      const nextDisks = disks(diskstats);
      const out = diskBytes(previousDisks, nextDisks);
      if (cpu && previousCpu) {
        const total = cpu.total - previousCpu.total;
        const busy = cpu.busy - previousCpu.busy;
        if (total > 0 && busy >= 0 && busy <= total && Number.isFinite(total))
          out.cpuPct = 100 * (busy / total);
      }
      previousCpu = cpu;
      previousDisks = nextDisks;
      const { totalGB, availableGB } = parseMeminfo(memory);
      if (
        totalGB > 0 &&
        Number.isFinite(totalGB) &&
        availableGB <= totalGB &&
        /^MemAvailable:\s+\d+ kB/m.test(memory)
      ) {
        out.memUsedGiB = Math.round((totalGB - availableGB) * 10) / 10;
        out.memAvailableGiB = availableGB;
      }
      const ioPct = parseIoPressure(pressure);
      if (ioPct !== undefined) out.ioPct = ioPct;
      return out;
    },
    async gpu(): Promise<Reading> {
      const [out, gateway] = await Promise.all([
        cardMetrics(gpus).catch((): Reading => ({})),
        inferenceFile ? readGateway(inferenceFile, Date.now()).catch(() => undefined) : undefined,
      ]);
      if (gateway) {
        out.inferenceWaiting = gateway.waiting;
        out.inferenceLatencyMs = gateway.latencyMs;
        if (gateway.running !== undefined) out.inferenceRunning = gateway.running;
        if (gateway.kvCachePct !== undefined) out.inferenceKvCachePct = gateway.kvCachePct;
      }
      return out;
    },
  };
}
