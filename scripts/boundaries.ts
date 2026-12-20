// Enforces the module dependency table in docs/design.md §3: Orbit's four layers (L1 API, L2 BENCH,
// L3 RUNS, L4 EXEC) and the evidence column. A module never imports a higher layer.
// Usage: node scripts/boundaries.ts [srcDir [webSrcDir]]
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

/** Shared data shapes and generic helpers. */
const BASE = ["contracts", "lib"];
/** Configuration and the single local store. */
const CORE = [...BASE, "config", "store"];
/**
 * Below the Run service: raw evidence (records), L4 infrastructure (executor, workspace), the
 * ledger's algorithms (resources) and the credentials and Agent definitions that L3 prepares for a
 * Run and L2 evaluates (auth, harness, sessions).
 */
const FOUNDATION = ["records", "workspace", "executor", "resources", "auth", "notify"];
const AGENTS = ["harness", "sessions"];

/** module -> modules it may import (itself is always allowed). A `module/sub` key is its own module. */
export const RULES: Record<string, string[]> = {
  contracts: [],
  lib: [],
  config: BASE,
  store: BASE,
  records: CORE,
  workspace: CORE,
  resources: CORE,
  auth: CORE,
  notify: CORE,
  // L4: execution backends write raw evidence into the Run's records.
  executor: [...CORE, "records"],
  harness: [...CORE, "auth", "executor"],
  sessions: [...CORE, "records", "harness"],
  // L3: Run lifecycle, admission, leases, placement.
  runs: [...CORE, ...FOUNDATION, ...AGENTS],
  cluster: [...CORE, "resources", "workspace", "records", "runs"],
  // L2 Benchmark integration and runtime adaptation: the adapter side of the bench protocol, run
  // as `orbit __adapter`. It describes Runs and reads their results, never the engine's state.
  "bench/adapters": [...BASE, "config", ...AGENTS],
  // L2 Benchmark library: registrations, the shipped catalog and dataset preparation.
  "bench/library": [...CORE, "workspace", "runs"],
  // L2 Evaluation Engine; reaches execution only through runs.
  bench: [...CORE, ...FOUNDATION, ...AGENTS, "runs", "bench/library"],
  // L1: the daemon composes everything; clients talk HTTP only.
  feishu: [...CORE, "notify"],
  daemon: [
    ...CORE,
    ...FOUNDATION,
    ...AGENTS,
    "runs",
    "bench",
    "bench/adapters",
    "bench/library",
    "cluster",
    "feishu",
  ],
  client: [...BASE, "config"],
  cli: [...BASE, "config", "client"],
};

/** Files directly under src/ are composition roots and may import any module. */
const ROOT = "<root>";

export interface Violation {
  file: string;
  line: number;
  message: string;
}

const IMPORT_RE =
  /(?:^|[\s;])(?:import|export)\s[^;]*?from\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;

function moduleOf(srcDir: string, file: string): string {
  const rel = relative(srcDir, file).split(sep);
  if (rel.length === 1) return ROOT;
  const sub = `${rel[0]}/${rel[1]}`;
  return rel.length > 2 && sub in RULES ? sub : (rel[0] ?? ROOT);
}

export function checkFile(srcDir: string, file: string, text: string): Violation[] {
  const from = moduleOf(srcDir, file);
  const out: Violation[] = [];
  for (const m of text.matchAll(IMPORT_RE)) {
    const spec = m[1] ?? m[2];
    if (!spec?.startsWith(".")) continue;
    const line = text.slice(0, m.index).split("\n").length;
    const target = resolve(dirname(file), spec);
    const rel = relative(srcDir, target);
    if (rel.startsWith("..")) {
      out.push({ file, line, message: `imports outside src: ${spec}` });
      continue;
    }
    const to = moduleOf(srcDir, target);
    if (to === ROOT) {
      out.push({ file, line, message: `modules must not import composition roots: ${spec}` });
      continue;
    }
    if (from === ROOT || from === to) continue;
    const allowed = RULES[from];
    if (!allowed) {
      out.push({
        file,
        line,
        message: `unknown module "${from}"; add it to scripts/boundaries.ts and docs/design.md`,
      });
    } else if (!(to in RULES)) {
      out.push({ file, line, message: `unknown module "${to}"` });
    } else if (!allowed.includes(to)) {
      out.push({ file, line, message: `${from} must not depend on ${to} (${spec})` });
    }
  }
  return out;
}

const PKG_IMPORT_RE =
  /(?:^|[\s;])(import|export)(\s+type)?\s[^;]*?from\s+["'](@zjunlp\/orbit[^"']*)["']/g;

/**
 * The Web bundle may use the daemon's contracts as types only (no zod, no Node code), plus the
 * dependency-free run naming, bench metric, schedule trace and category rules at runtime.
 */
export function checkWebFile(srcDir: string, file: string, text: string): Violation[] {
  const out: Violation[] = [];
  for (const m of text.matchAll(IMPORT_RE)) {
    const spec = m[1] ?? m[2];
    if (!spec?.startsWith(".")) continue;
    if (relative(srcDir, resolve(dirname(file), spec)).startsWith("..")) {
      const line = text.slice(0, m.index).split("\n").length;
      out.push({ file, line, message: `web imports outside its src: ${spec}` });
    }
  }
  for (const m of text.matchAll(PKG_IMPORT_RE)) {
    const line = text.slice(0, m.index).split("\n").length;
    if (
      [
        "@zjunlp/orbit/naming",
        "@zjunlp/orbit/metrics",
        "@zjunlp/orbit/schedule-trace",
        "@zjunlp/orbit/taxonomy",
      ].includes(m[3] ?? "")
    )
      continue;
    if (m[3] !== "@zjunlp/orbit/contracts")
      out.push({
        file,
        line,
        message: `web may only import @zjunlp/orbit/contracts (types), /naming, /metrics, /schedule-trace or /taxonomy: ${m[3]}`,
      });
    else if (!m[2])
      out.push({ file, line, message: "web must import contracts with `import type`" });
  }
  return out;
}

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    return /\.tsx?$/.test(e.name) ? [p] : [];
  });
}

export function checkDir(srcDir: string, check = checkFile): Violation[] {
  return walk(srcDir).flatMap((f) => check(srcDir, f, readFileSync(f, "utf8")));
}

if (import.meta.main) {
  const srcDir = resolve(process.argv[2] ?? "packages/orbit/src");
  const webDir = resolve(process.argv[3] ?? "packages/web/src");
  const violations = [...checkDir(srcDir), ...checkDir(webDir, checkWebFile)];
  for (const v of violations)
    console.error(`${relative(process.cwd(), v.file)}:${v.line} ${v.message}`);
  if (violations.length > 0) process.exit(1);
  console.log(
    `boundaries ok (${relative(process.cwd(), srcDir)}, ${relative(process.cwd(), webDir)})`,
  );
}
