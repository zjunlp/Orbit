import {
  type AdaptiveWindow,
  type DatasetPullStatus,
  type DoctorReport,
  type FolderStat,
  type GpuProcess,
  isTerminal,
  type Lease,
  type Ledger,
  type Metrics,
  type NodeResources,
  type PreparationStatus,
  type Run,
  type RunTokens,
  runDisplayName,
  type TokenUsage,
} from "../contracts/index.ts";
import { checkpointRemainingMin, resourceReadings } from "../contracts/metrics.ts";
import { folderTree, shellQuote } from "../contracts/naming.ts";

export function duration(ms: number): string {
  if (ms < 0) ms = 0;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  return `${h}h${String(m % 60).padStart(2, "0")}m`;
}

export function runDuration(r: Run, now = Date.now()): string {
  if (!r.startedAt) return "-";
  const end = r.endedAt ? Date.parse(r.endedAt) : now;
  return duration(end - Date.parse(r.startedAt));
}

export function table(rows: string[][], trim = false): string {
  const widths =
    rows[0]?.map((_, i) => rows.reduce((max, row) => Math.max(max, row[i]?.length ?? 0), 0)) ?? [];
  return rows
    .map((r) => {
      const line = r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i] ?? 0))).join("  ");
      return trim ? line.trimEnd() : line;
    })
    .join("\n");
}

export function cancellationStatus(r: Run): string {
  if (
    r.stopRequested === "cancel" &&
    (r.state === "lost" ? r.cleanup !== "done" : !isTerminal(r.state))
  )
    return `cancellation requested${r.remote ? `; waiting for ${r.node}` : ""}`;
  return "";
}

export function formatRuns(runs: Run[]): string {
  if (runs.length === 0) return "no runs";
  const multi =
    new Set(runs.map((r) => r.node)).size > 1 ||
    runs.some((r) => r.remote || r.placement?.mode === "target");
  const rows = [["ID", "STATE", "GROUP", "NAME", "GPUS", "TIME", "COMMIT", "INFO"]];
  if (multi) rows[0]?.splice(5, 0, "NODE");
  for (const r of runs) {
    const code = r.code ? `${r.code.commit?.slice(0, 7) ?? "-"}${r.code.dirty ? "*" : ""}` : "-";
    const gpus = r.lease?.gpuIds.length
      ? String(r.lease.gpuIds.length)
      : String(r.spec.resources.gpus);
    const cleanup = isTerminal(r.state) && r.cleanup !== "done" ? `cleanup ${r.cleanup}` : "";
    const row = [
      r.id,
      r.state,
      r.spec.group ?? "-",
      runDisplayName(r.spec),
      gpus,
      runDuration(r),
      code,
      [cancellationStatus(r), cleanup, r.reason].filter(Boolean).join("; "),
    ];
    const target = r.placement?.mode === "target" ? r.placement.node : "-";
    if (multi) row.splice(5, 0, r.state === "queued" ? target : r.node);
    rows.push(row);
  }
  return table(rows);
}

export function registrationStatus({ state, run }: DatasetPullStatus | PreparationStatus): string {
  if (!isTerminal(run.state)) return run.state;
  if (run.cleanup === "pending") return `Run ${run.state} · waiting for cleanup`;
  if (run.cleanup === "failed") return `Run ${run.state} · cleanup failed (orbit show ${run.id})`;
  return state;
}

export function formatRun(r: Run, summary?: Record<string, number>, metrics?: Metrics): string {
  const lines = [
    `${r.id}  ${r.state}${r.reason ? ` (${r.reason})` : ""}`,
    `  name     ${r.spec.name ?? `${runDisplayName(r.spec)} (from the command)`}   group ${r.spec.group ?? "-"}   folder ${r.folder || "-"}`,
    `  command  ${shellQuote(r.spec.command)}`,
    `  image    ${r.image ?? r.spec.dockerfile ?? "-"}${r.imageId ? `  (${r.imageId.slice(0, 19)})` : ""}`,
    `  request  ${r.spec.resources.gpus} GPU, ${r.spec.resources.cpus} CPU, ${r.spec.resources.memGB} GB`,
    `  node     ${r.node}${r.remote ? " (remote; outputs stay there)" : ""}${r.origin ? ` (from ${r.origin})` : ""}`,
  ];
  if (r.state === "queued" && r.placement?.mode === "target")
    lines.push(
      `  target   ${r.placement.node}${r.placement.gpuIds ? ` · ${r.placement.gpuIds.join(", ")}` : ""}`,
    );
  if (r.spec.services.length) {
    const status = (name: string) => r.services.find((s) => s.name === name);
    const svc = r.spec.services.map((s) => {
      const st = status(s.name);
      const lim = s.cpus || s.memGB ? ` ${s.cpus ?? "-"} CPU/${s.memGB ?? "-"} GB` : "";
      return `${s.name}${lim}${st?.failure ? ` (failed: ${st.failure})` : st ? "" : " (not started)"}`;
    });
    lines.push(`  services ${svc.join(", ")}  (logs in output/services/)`);
  }
  if (r.lease)
    lines.push(
      `  lease    ${r.lease.state} ${r.lease.gpuIds.join(", ") || "no GPUs"}${r.spec.services.length ? `, ${r.lease.cpus} CPU, ${r.lease.memGB} GB with services` : ""}`,
    );
  if (r.remote && isTerminal(r.state) && r.cleanup !== "done")
    lines.push(
      `  warning  cleanup unconfirmed on ${r.node}; resources may still be in use. Reconnect the original worker to confirm cleanup.`,
    );
  const stopping = cancellationStatus(r);
  if (stopping) lines.push(`  stopping ${stopping}`);
  if (r.remote && isTerminal(r.state) && r.recordSync !== "complete")
    lines.push(
      r.recordSync === "pending"
        ? `  records  records are still syncing from ${r.node}; logs and metrics may be incomplete. Keep the original worker connected.`
        : `  records  sync status is unknown; logs and metrics may be incomplete.`,
    );
  if (r.usage) lines.push(`  usage    ${formatUsage(r)}`);
  lines.push(`  tokens   ${formatTokens(r.tokens)}`);
  if (r.checkpoint) {
    const { state, sizeBytes, reason, session } = r.checkpoint;
    let hint = reason ? `: ${reason}` : "";
    if (state === "ready") {
      const remaining = checkpointRemainingMin(r);
      if (r.cleanup !== "done") hint = "; resume requires confirmed cleanup";
      else if (remaining !== undefined && remaining <= 0)
        hint = "; execution time budget exhausted";
      else if (session) hint = `; orbit resume ${r.id}`;
      else
        hint = `; supply your own command\n  example  orbit resume ${r.id} --command 'ls "$ORBIT_OUTPUT"'`;
    }
    lines.push(
      `  checkpoint ${state}${sizeBytes === null ? "" : ` ${fmtBytes(sizeBytes)}`}${hint}`,
    );
  }
  if (r.sizeBytes !== null)
    lines.push(`  disk     ${fmtBytes(r.sizeBytes)}${r.remote ? " (local mirror)" : ""}`);
  if (r.code) {
    const c = r.code;
    lines.push(
      `  code     ${c.repo}${c.subdir ? `/${c.subdir}` : ""} @ ${c.commit?.slice(0, 12) ?? "(no commit)"}${c.dirty ? ` +${c.changedFiles.length} changed` : ""}`,
    );
    if (c.skippedSubmodules.length)
      lines.push(
        `  warning  submodule contents are not snapshotted: ${c.skippedSubmodules.join(", ")}`,
      );
    if (r.spec.dockerfile && c.dockerfile !== undefined)
      lines.push(
        c.dockerfile
          ? `  recipe   ${c.dockerfile} (snapshot)`
          : `  recipe   ${r.spec.dockerfile} (external)`,
      );
  }
  lines.push(
    `  time     created ${r.createdAt}  ran ${runDuration(r)}  exit ${r.exitCode ?? "-"}  cleanup ${r.cleanup}`,
  );
  if (Object.keys(r.spec.params).length)
    lines.push(
      `  params   ${Object.entries(r.spec.params)
        .map(([k, v]) => `${k}=${v}`)
        .join(" ")}`,
    );
  if (r.spec.agent)
    lines.push(
      `  agent    ${r.spec.agent.harness} ${r.spec.agent.sessionId ?? "(session unknown)"}`,
    );
  if (summary && Object.keys(summary).length) {
    lines.push(
      `  metrics  ${Object.entries(summary)
        .map(([k, v]) => `${k}=${fmtNum(v)}`)
        .join("  ")}`,
    );
  }
  if (metrics) {
    if (metrics.invalidLines)
      lines.push(
        `  warning  metrics: skipped ${metrics.invalidLines} invalid line(s)${metrics.oversizedLines ? ` (${metrics.oversizedLines} exceed 1 MiB)` : ""}`,
      );
    for (const sample of metrics.invalidSamples ?? [])
      lines.push(`           line ${sample.line}: ${metricReadReasons[sample.reason]}`);
    if (metrics.omittedValues)
      lines.push(
        `  warning  metrics: omitted ${metrics.omittedValues} numeric value(s); non-finite values or unsupported keys/series limits`,
      );
    if (metrics.pendingLine)
      lines.push(
        "  metrics  waiting for the last line to finish; append a newline to $ORBIT_METRICS",
      );
    for (const s of metricsReadInfo(metrics).sampledSeries)
      lines.push(
        `  sampled  ${s.key}: ${s.shown}/${s.total} points; min ${fmtNum(s.min ?? NaN)}, max ${fmtNum(s.max ?? NaN)}; latest value retained`,
      );
  }
  if (r.note) lines.push(`  note     ${r.note.split("\n").join("\n           ")}`);
  return lines.join("\n");
}

const metricReadReasons = {
  json: "invalid JSON",
  object: "expected a JSON object",
  step: "step must be finite",
  size: "line exceeds 1 MiB",
};

export function metricsReadInfo(metrics: Metrics) {
  const { series, summary: _summary, ...diagnostics } = metrics;
  return {
    ...diagnostics,
    sampledSeries: series
      .filter((s) => s.totalPoints !== undefined)
      .map((s) => ({
        key: s.key,
        shown: s.points.length,
        total: s.totalPoints,
        min: s.min,
        max: s.max,
      })),
  };
}

export function fmtNum(v: number): string {
  if (Number.isInteger(v)) return String(v);
  const a = Math.abs(v);
  return a !== 0 && (a < 1e-3 || a >= 1e5) ? v.toExponential(3) : String(Number(v.toPrecision(5)));
}

/** One line per process holding memory: who, what, and for how long. Unknown parts are `?`. */
function processLine(p: GpuProcess, now: number): string {
  const started = p.startedAt ? Date.parse(p.startedAt) : null;
  const age = started !== null && Number.isFinite(started) ? duration(now - started) : "unknown";
  const where = p.runId
    ? `run ${p.runId}${p.container ? ` (${p.container})` : ""}`
    : (p.container ?? "no container");
  return `      pid ${p.pid}  ${p.memMiB} MiB  ${p.user ?? "unknown"}  ${p.command ?? "unknown"}  ${where}  ${age}`;
}

export function formatAdaptiveWindow(last: AdaptiveWindow): string {
  const q = last.inference;
  const host = `${last.from} → ${last.to} (${last.reason})`;
  const parts = [last.at, q || last.ioState ? `Docker ${host}` : host];
  if (last.ioState) parts.push(`I/O ${last.ioState}`);
  if ((q || last.ioState) && last.pressure?.length)
    parts.push(`host pressure ${last.pressure.join(", ")}`);
  if (q) {
    parts.push(`Inference ${q.from} → ${q.to} (${q.reason})`);
    if (q.pressure?.length) parts.push(`inference pressure ${q.pressure.join(", ")}`);
    if (last.jointProbe) parts.push("joint probe");
  }
  if (last.floorWindows !== undefined) parts.push(`single-slot windows ${last.floorWindows}`);
  if (last.floorProbe) parts.push("single-slot probe");
  if (q?.queueState) parts.push(`queue state ${q.queueState}`);
  if (q?.queueScope) parts.push(`queue ownership ${q.queueScope}`);
  if (last.localWaiting !== undefined) parts.push(`local waiting ${last.localWaiting}`);
  if (last.queuedMs !== undefined) {
    const coverage =
      last.queueCoverageMs === undefined ? "" : ` of ${last.queueCoverageMs / 1000}s observed`;
    parts.push(`queue nonempty ${last.queuedMs / 1000}s${coverage}`);
  }
  if (last.localQueuedMs !== undefined)
    parts.push(`local queue nonempty ${last.localQueuedMs / 1000}s`);
  if (last.localRequests !== undefined) parts.push(`local requests ${last.localRequests}`);
  return parts.join(" · ");
}

function formatNode(r: NodeResources, leases: Lease[], head: string, observe = false): string[] {
  const owners = (uuid: string) =>
    leases.filter((lease) => lease.state === "active" && lease.gpuIds.includes(uuid));
  const lines = [head];
  if (r.gpuError) lines.push(`gpus: unavailable (${r.gpuError})`);
  const now = Date.now();
  for (const g of r.gpus) {
    const held = owners(g.uuid);
    const state = held.length
      ? `${held.length === 1 ? "run" : "runs"} ${held.map((lease) => lease.runId).join(", ")}`
      : g.memoryReliable === false
        ? "memory measurement unavailable"
        : g.available
          ? observe
            ? "idle"
            : "free"
          : "busy (external or unattributed)";
    const util = g.utilPct === null ? "-" : `${g.utilPct}%`;
    lines.push(
      `  gpu${g.index} ${g.name}  ${g.memoryReliable === false ? "unknown" : g.memUsedMiB}/${g.memTotalMiB} MiB  util ${util.padStart(4)}  ${state}`,
    );
    if (g.scheduling) {
      const capacity = g.scheduling;
      lines.push(
        `      shared memory: ${(Math.floor(capacity.freeMiB / 102.4) / 10).toFixed(1)} GiB schedulable; ${(capacity.reservedMiB / 1024).toFixed(1)} GiB reserved; ${(capacity.headroomMiB / 1024).toFixed(1)} GiB headroom${!g.memoryReliable ? "; measurement unavailable" : ""}`,
      );
      for (const item of capacity.shared)
        lines.push(
          `      run ${item.runId} role ${item.role}: ${(item.reservedMiB / 1024).toFixed(1)} GiB reserved, ${(item.usedMiB / 1024).toFixed(1)} GiB attributed use`,
        );
    }
    for (const p of g.processes) lines.push(processLine(p, now));
  }
  for (const d of r.devices ?? []) {
    const held = leases
      .filter((l) => l.state === "active")
      .flatMap((l) =>
        l.roles.flatMap((role) =>
          (role.devices ?? [])
            .filter((x) => x.class === d.class)
            .map((x) => ({ ...x, runId: l.runId, role: role.role })),
        ),
      );
    const used = held.reduce((n, x) => n + x.count, 0);
    const free = d.exclusive && used ? 0 : Math.max(0, d.count - used);
    const availability = d.shared
      ? `${d.count} present (shared${d.count ? "" : "; unavailable"})`
      : `${free}/${d.count} free${d.exclusive ? " (exclusive)" : ""}`;
    lines.push(`device  ${d.class}  ${availability}${d.detail ? `  ${d.detail}` : ""}`);
    for (const x of held)
      lines.push(
        `      run ${x.runId}  role ${x.role}  ${x.count} ${d.shared ? "requested" : "leased"}${x.paths.length ? `  ${x.paths.join(", ")}` : ""}`,
      );
  }
  const leasedCpu = leases.reduce((n, x) => n + x.cpus, 0);
  const leasedMem = leases.reduce((n, x) => n + x.memGB, 0);
  lines.push(
    `cpu     ${r.cpu.count} cores, ${observe ? "" : `${leasedCpu} leased, `}${r.cpu.busy} in use, load ${r.cpu.load1}`,
  );
  const cpu = r.cpu.scheduling;
  if (!observe)
    lines.push(
      cpu
        ? `        ${(Math.floor(cpu.freeCpus * 100) / 100).toFixed(2)} CPUs schedulable; ${cpu.creditedCpus.toFixed(2)} measured within active budgets; ${cpu.outsideCpus.toFixed(2)} outside or unattributed; readings for ${cpu.measuredRuns}/${cpu.totalRuns} active runs`
        : "        CPU scheduling capacity not reported by this node",
    );
  lines.push(
    `memory  ${r.memory.totalGB} GB, ${observe ? "" : `${leasedMem} leased, `}${r.memory.availableGB} available`,
  );
  const memory = r.memory.scheduling;
  if (memory)
    lines.push(
      `        ${(Math.floor(memory.freeGB * 100) / 100).toFixed(2)} GB schedulable; ${memory.pendingGB.toFixed(2)} GB reserved ahead; container readings for ${memory.measuredRuns}/${memory.totalRuns} active runs`,
    );
  const disk =
    r.disk.totalGB > 0 ? `${r.disk.freeGB}/${r.disk.totalGB} GB free` : "capacity unavailable";
  const inodes = r.disk.freeInodes === 0 ? ", no free inodes for new files" : "";
  lines.push(`disk    ${disk}${inodes} (${r.disk.path})`);
  if (observe) return lines;
  lines.push(
    r.admission
      ? `startup ${r.admission.starting}/${r.admission.maxStarting} preparing; ${r.admission.reason ?? "startup slots available"}`
      : "startup capacity not reported by this node",
  );
  if (r.admission?.maxConcurrentDockerRuns !== undefined)
    lines.push(
      `docker  ${r.admission.activeDockerRuns ?? 0}/${r.admission.maxConcurrentDockerRuns} active (includes startup and cleanup)`,
    );
  const adaptive = r.admission?.adaptive;
  if (adaptive) {
    const { limit, ceiling, initial, step, windowSec, last } = adaptive;
    lines.push(
      `adaptive  Docker limit ${limit}, ceiling ${ceiling}, initial ${initial}, step ${step}, window ${windowSec}s`,
    );
    if (adaptive.version)
      lines.push(
        `          v${adaptive.version} · probe from ${adaptive.probeFrom ?? "-"} · cooldown ${adaptive.cooldown ?? 0} windows`,
      );
    const switches = [];
    if (adaptive.attributeQueue !== undefined)
      switches.push(`queue attribution ${adaptive.attributeQueue ? "on" : "off"}`);
    if (adaptive.recoverFloor !== undefined)
      switches.push(`single-slot recovery ${adaptive.recoverFloor ? "on" : "off"}`);
    if (switches.length) lines.push(`          ${switches.join(" · ")}`);
    const q = adaptive.inference;
    if (q)
      lines.push(
        `          Inference limit ${q.limit}, ceiling ${q.ceiling}, initial ${q.initial} · ${r.admission?.activeInferenceRuns ?? "-"}/${q.limit} active · probe from ${q.probeFrom ?? "-"} · cooldown ${q.cooldown ?? 0} windows`,
      );
    if (last) {
      const signals = [
        `CPU ${last.cpuPct.toFixed(1)}%`,
        `RAM available ${last.memoryAvailablePct.toFixed(1)}%`,
        `OOM events ${last.ooms}`,
      ];
      if (last.ioPct !== undefined) signals.push(`I/O pressure ${last.ioPct.toFixed(1)}%`);
      if (last.ioAvg60Pct !== undefined) signals.push(`I/O avg60 ${last.ioAvg60Pct.toFixed(1)}%`);
      if (last.ioFullPct !== undefined)
        signals.push(`I/O full avg10 ${last.ioFullPct.toFixed(1)}%`);
      if (last.startupMs !== undefined)
        signals.push(`mean startup ${Math.round(last.startupMs)} ms`);
      if (last.waiting !== undefined) signals.push(`inference waiting ${last.waiting}`);
      if (last.latencyMs !== undefined) signals.push(`latency ${Math.round(last.latencyMs)} ms`);
      if (last.blockedMs !== undefined)
        signals.push(
          `${last.inference ? "host " : ""}blocked ${(last.blockedMs / 1000).toFixed(1)}s`,
        );
      if (last.inference) {
        if (last.drainingMs !== undefined)
          signals.push(`host draining ${(last.drainingMs / 1000).toFixed(1)}s`);
        signals.push(
          `inference runs ${last.inference.active} active, ${last.inference.completedRuns} completed`,
          `inference blocked ${(last.inference.blockedMs / 1000).toFixed(1)}s`,
          `inference draining ${(last.inference.drainingMs / 1000).toFixed(1)}s`,
        );
        if (last.jointBlockedMs !== undefined)
          signals.push(`jointly blocked ${(last.jointBlockedMs / 1000).toFixed(1)}s`);
      }
      if (last.evidence) signals.push(`activity ${last.evidence}`);
      if (last.latencyStale) signals.push("no recent latency");
      if (last.stale) signals.push("inference data stale or unavailable");
      lines.push(
        `          ${formatAdaptiveWindow(last)} · ${last.backlogged ? "backlogged" : "no backlog"}`,
        `          ${(last.elapsedMs / 1000).toFixed(1)}s · ${last.ratePerMinute.toFixed(2)} ${last.metric === "trials" ? "valid trials" : "successful runs"}/min · successful Runs ${last.completedRuns} · trials ${last.validTrials} valid, ${last.invalidTrials} invalid`,
        `          ${signals.join(" · ")}`,
      );
    } else lines.push("          awaiting first window");
  }
  const split = r.admission?.staticSplit;
  if (split) {
    lines.push(
      `static-split  ${split.chains.length} chains; per chain ${split.dockerPerChain ?? "unset"} Docker slots, ${split.cpusPerChain.toFixed(2)} CPUs, ${split.memGBPerChain.toFixed(2)} GB`,
    );
    for (const u of split.chains)
      lines.push(`    ${u.chain}  ${u.docker} Docker, ${u.cpus} CPUs, ${u.memGB} GB reserved`);
  }
  return lines;
}

export function formatLedger(l: Ledger): string {
  const lines = formatNode(l.resources, l.leases, `node ${l.resources.node}`);
  for (const n of l.nodes) {
    const state =
      (!n.online
        ? "offline"
        : n.mode !== "observe"
          ? "online"
          : n.observeOnly === false
            ? "execution setup pending"
            : "observe only") + (n.error ? ` (${n.error})` : "");
    const head = `\nnode ${n.name}  ${n.url}  ${state}`;
    if (!n.info) {
      lines.push(head);
      continue;
    }
    lines.push(...formatNode(n.info.resources, n.info.leases, head, n.mode === "observe"));
    if (n.mode === "observe") continue;
    lines.push(`queue   ${n.info.queued} waiting there`);
    if (n.info.datasets.length) lines.push(`data    ${n.info.datasets.join(", ")}`);
  }
  lines.push(`${l.nodes.length ? "\n" : ""}queue   ${l.queued.length === 0 ? "empty" : ""}`);
  for (const q of l.queued) lines.push(`  ${q.runId}  ${q.reason ?? ""}`);
  return lines.join("\n");
}

export function formatDoctor(r: DoctorReport): string {
  return r.checks
    .map((c) => `${c.ok ? (c.warn ? "warn" : "ok  ") : "FAIL"} ${c.name.padEnd(11)} ${c.detail}`)
    .join("\n");
}

/** 1.2 GB, 340 MB, 12 KB */
export function fmtBytes(n: number): string {
  const u = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${i === 0 || v >= 10 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
}

/** Folders with totals over their subfolders, as an indented tree. */
export function formatFolders(fs: FolderStat[]): string {
  if (fs.length === 0) return "no folders; file runs with `orbit mv <id...> <folder>` or --folder";
  const rows = [["FOLDER", "RUNS", "JOBS", "ACTIVE", "SIZE"]];
  for (const f of folderTree(fs)) {
    rows.push([
      `${"  ".repeat(f.depth)}${f.name}/`,
      String(f.runs),
      String(f.jobs),
      String(f.active),
      fmtBytes(f.sizeBytes),
    ]);
  }
  return table(rows);
}

/** Whole-Run measured use and independent main-container requests. */
export function formatUsage(r: Run): string {
  const u = r.usage;
  if (!u) return "-";
  const res = r.spec.resources;
  const known = resourceReadings(u);
  const parts = [
    known.memory ? `memory ${u.peakMemGB} GiB total peak` : "RAM not measured",
    known.cpu ? `CPU ${u.peakCpus} total peak / ${u.meanCpus} mean` : "CPU not measured",
    `main request ${res.memGB} GiB RAM / ${res.cpus} CPU`,
  ];
  if (known.gpu && u.peakGpuMemGB !== null)
    parts.push(`GPU memory ${u.peakGpuMemGB} GiB total peak`);
  if (known.gpu && u.peakGpuMemPerCardGB != null)
    parts.push(`${u.peakGpuMemPerCardGB} GiB busiest-card peak`);
  if (!known.gpu && (res.gpus || r.spec.services.some((service) => service.gpus || service.gpusOf)))
    parts.push("GPU memory not measured");
  if (u.oomKilled) parts.push("OUT OF MEMORY");
  else if (u.oomKills) parts.push(`${u.oomKills} killed for memory`);
  return parts.join(", ");
}

export const compactTable = (rows: string[][]): string => table(rows, true);

export function formatTokens(tokens: RunTokens | null | undefined, compact = false): string {
  if (!tokens) return "Not recorded";
  const n = (value: number | null) => (value === null ? "not recorded" : String(value));
  const parts = [
    `input ${n(tokens.input)}`,
    `output ${n(tokens.output)}`,
    `${n(tokens.calls)} calls`,
  ];
  if (!compact)
    parts.push(
      `cached input ${n(tokens.cachedInput)}`,
      `cache write ${n(tokens.cacheWrite)}`,
      `reasoning ${n(tokens.reasoning)}`,
    );
  if (tokens.costUsd !== undefined) parts.push(`$${tokens.costUsd.toFixed(6)} reported`);
  return parts.join(" · ");
}

export function formatTokenUsage(usage: TokenUsage | undefined): string {
  return usage
    ? `${formatTokens(usage.tokens, true)} · ${usage.recordedRuns}/${usage.runs} runs recorded`
    : "Not recorded";
}
