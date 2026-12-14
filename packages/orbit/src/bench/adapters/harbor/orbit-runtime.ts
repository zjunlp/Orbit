// Orbit's own (TypeScript) Harbor runtime: the solve Run in the task environment, then the verifier
// either in the same container (`after`, Harbor's shared mode) or in a separate verify Run, and the
// reward read from /logs/verifier. Kept as an explicitly selected compatibility runtime and baseline
// next to the official one (official-runtime.ts); a failure never switches runtimes.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import type { FailureKind, Method } from "../../../contracts/index.ts";
import type { RunDescription, ScoreReply } from "../handlers.ts";
import { extensionOf } from "./extensions.ts";
import { type HarborImage, type HarborTask, num, rewardScaleIssue, table } from "./task.ts";

/**
 * The verifier command. The chmod is best effort: an image that runs as a non-root USER cannot change
 * the mode of the mounted /tests, so the tests are staged executable on the host instead (and the
 * script keeps its own shebang).
 */
const VERIFY_COMMAND =
  "mkdir -p /logs/verifier /logs/agent && chmod +x /tests/test.sh 2>/dev/null; (/tests/test.sh) > /logs/verifier/test-stdout.txt 2>&1";

function imageFields(img: HarborImage | null): { image: string } | { dockerfile: string } {
  if (!img) throw new Error("task has no environment image");
  return img;
}

/** Solve run: the Agent (or the oracle solution) in the task environment, as the image's user. */
export function harborSolveSpec(
  t: HarborTask,
  method: Method,
  staging: string,
  timeoutMin?: number,
): RunDescription {
  if (method.agent === "external")
    throw new Error("Harbor does not support external methods; use a compatible adapter");
  const mounts: RunDescription["mounts"] = [];
  // Harbor layers the task's variables over those of the compose file's `main`.
  const base = { ...t.compose?.env, ...t.env.vars };
  const env = method.agent === "oracle" ? { ...base, ...t.solutionEnv } : base;
  const c = t.compose;
  const extension = extensionOf(t.extension);
  const run = {
    ...imageFields(t.env.image),
    resources: {
      gpus: t.env.gpus,
      cpus: t.env.cpus,
      memGB: t.env.memGB,
      ...(t.env.gpuModels?.length ? { gpuModels: t.env.gpuModels } : {}),
      ...(c?.mainGpuMemGB ? { gpuMemGB: c.mainGpuMemGB } : {}),
    },
    ...(c?.mainShmGB ? { shmGB: c.mainShmGB } : {}),
    mounts,
    env,
    network: t.env.network,
    root: true,
    ...(t.agentUser ? { commandUser: t.agentUser } : {}),
    workdir: t.env.workdir ?? c?.workdir ?? "image",
    timeoutMin: timeoutMin ?? (t.agentTimeoutSec ? t.agentTimeoutSec / 60 : undefined),
    collect: t.artifacts.filter((a) => !a.service).map((a) => a.source),
    // Harbor mounts these into the Agent's environment; tasks may expect them to exist.
    mkdirs: ["/logs/agent", "/logs/verifier", "/logs/artifacts"],
    ...(t.hooks.length ? { hooks: t.hooks } : {}),
    ...(c?.services.length
      ? {
          services: c.services.map((s) => ({
            ...(extension?.service ? extension.service(s, staging) : s),
            collect: t.artifacts.filter((a) => a.service === s.name).map((a) => a.source),
          })),
          networks: c.networks,
          runNetworks: c.runNetworks,
          dependsOn: c.dependsOn,
          volumes: c.volumes,
          volumeMounts: c.mainVolumes,
          ...(c.mainPidsLimit ? { pidsLimit: c.mainPidsLimit } : {}),
        }
      : {}),
  };
  if (t.verifier.mode === "shared") {
    const tests = join(staging, "tests");
    mkdirSync(staging, { recursive: true });
    cpSync(join(t.dir, "tests"), tests, { recursive: true });
    // A bind mount keeps this mode; the verifier may run as an image USER that cannot chmod it.
    if (existsSync(join(tests, "test.sh"))) chmodSync(join(tests, "test.sh"), 0o755);
    Object.assign(run, {
      after: {
        // Harbor's verifier command: executable test.sh, output kept with the reward.
        command: ["sh", "-c", VERIFY_COMMAND],
        timeoutMin: t.verifierTimeoutSec ? t.verifierTimeoutSec / 60 : 10,
        env: t.verifier.vars,
        copy: [{ source: tests, target: "/tests" }],
        network: t.verifier.network,
        collect: ["/logs/verifier"],
      },
    });
  }
  if (method.agent === "oracle") {
    const sol = join(staging, "solution");
    mkdirSync(staging, { recursive: true });
    cpSync(join(t.dir, "solution"), sol, { recursive: true });
    mounts.push({ source: sol, target: "/solution", mode: "rw" });
    return { ...run, command: ["bash", "/solution/solve.sh"] };
  }
  if (method.agent === "empty") return { ...run, command: ["true"] };
  return {
    ...run,
    agentTask: { instruction: readFileSync(join(t.dir, "instruction.md"), "utf8") },
  };
}

/**
 * Verify run: the verifier image with the collected artifacts copied in (and tests/ at /tests unless
 * the image has its own); `/logs/verifier` (reward) is collected back. Missing artifacts are left
 * out, so the tests see what the Agent actually produced.
 */
export function harborVerifySpec(
  t: HarborTask,
  solveOutput: string,
  staging: string,
): { spec: RunDescription; missing: string[] } {
  const mounts: RunDescription["mounts"] = [];
  const missing: string[] = [];
  for (const a of t.artifacts) {
    const src = a.service
      ? join(solveOutput, "services", a.service, a.source)
      : join(solveOutput, "collected", a.source);
    const copy = join(staging, "artifacts", a.source);
    if (!existsSync(src)) {
      if (!a.optional) {
        missing.push(a.source);
        continue;
      }
      mkdirSync(copy, { recursive: true });
    } else {
      mkdirSync(dirname(copy), { recursive: true });
      if (a.exclude?.length && lstatSync(src).isDirectory()) {
        // Harbor transfers exclusions through tar; filesystem globs differ for ./paths and *.
        const temporary = mkdtempSync(join(staging, "artifact-filter-"));
        try {
          const archive = join(temporary, "artifact.tar");
          execFileSync("tar", [
            "-cf",
            archive,
            ...a.exclude.map((p) => `--exclude=${p}`),
            "-C",
            src,
            ".",
          ]);
          mkdirSync(copy, { recursive: true });
          execFileSync("tar", ["-xf", archive, "--no-same-owner", "-C", copy]);
        } finally {
          rmSync(temporary, { recursive: true, force: true });
        }
      } else cpSync(src, copy, { recursive: true });
    }
    mounts.push({ source: copy, target: a.destination, mode: "rw" });
  }
  if (!t.verifier.bundledTests) {
    const tests = join(staging, "tests");
    cpSync(join(t.dir, "tests"), tests, { recursive: true });
    mounts.push({ source: tests, target: "/tests", mode: "rw" });
  }
  return {
    spec: {
      ...imageFields(t.verifier.image),
      command: ["sh", "-c", VERIFY_COMMAND],
      resources: {
        gpus: t.verifier.gpus,
        cpus: t.verifier.cpus,
        memGB: t.verifier.memGB,
        ...(t.verifier.gpuModels?.length ? { gpuModels: t.verifier.gpuModels } : {}),
      },
      mounts,
      env: t.verifier.vars,
      network: t.verifier.network,
      root: true,
      workdir: t.verifier.workdir ?? "image",
      timeoutMin: t.verifierTimeoutSec ? t.verifierTimeoutSec / 60 : 10,
      collect: ["/logs/verifier"],
    },
    missing,
  };
}

/**
 * Messages upstream verifiers print when their own infrastructure failed, before writing a reward of
 * 0 anyway (design: integration-categories §3 ③). A 0 that comes with one is not the method's result.
 */
const UPSTREAM_FAULTS: { pattern: RegExp; failure: FailureKind; issue: string }[] = [
  // Harbor's TextArena adapter (tests/test.sh): the game server was unreachable or gave no reward.
  {
    // A game without a final result is not this fault: a method that never finished the game is a
    // legitimate 0 (the server answers 425 "game not finished yet"; the verifier writes 0 too).
    pattern: /✗ (Could not reach game server|Game server returned (?!425\b)\d+)/,
    failure: "infra",
    issue: "the game server did not report a result (the verifier wrote 0)",
  },
];

/** A grader script that crashed (not an assertion) before the wrapper wrote 0. */
const CRASH =
  /Traceback \(most recent call last\):[\s\S]*?\n(?!AssertionError)(\w+(?:Error|Exception)): ?(.{0,160})/;

/** The verifier log's last 64 KiB (the run wrote it; read as data only). */
function verifierLog(verifierDir: string): string {
  const file = join(verifierDir, "test-stdout.txt");
  try {
    const st = lstatSync(file);
    if (!st.isFile()) return "";
    const text = readFileSync(file, "utf8");
    return text.slice(-65_536);
  } catch {
    return "";
  }
}

/** The reward with upstream faults that a 0 may hide made visible (invalid, or an issue). */
export function harborReward(verifierDir: string): ScoreReply {
  const r = rawHarborReward(verifierDir);
  if (r.invalid || r.score !== 0) return r;
  const log = verifierLog(verifierDir);
  for (const f of UPSTREAM_FAULTS)
    if (f.pattern.test(log))
      return { score: null, maxScore: 1, invalid: true, failure: f.failure, issues: [f.issue] };
  const crash = CRASH.exec(log);
  if (crash)
    return {
      ...r,
      issues: [
        ...(r.issues ?? []),
        `the verifier raised ${crash[1]} (${crash[2]?.trim()}) and scored 0: check whether the solution or the grader failed`,
      ],
    };
  return r;
}

/** Reward from `reward.json` (the `reward` key, or its only key) or `reward.txt` (one number). */
function rawHarborReward(verifierDir: string): ScoreReply {
  const json = join(verifierDir, "reward.json");
  const txt = join(verifierDir, "reward.txt");
  const bad = (issue: string, failure: FailureKind = "scorer_error"): ScoreReply => ({
    score: null,
    maxScore: 1,
    issues: [issue],
    invalid: true,
    failure,
  });
  const fromTxt = (): ScoreReply | null => {
    if (!existsSync(txt)) return null;
    const raw = readFileSync(txt, "utf8").trim();
    const n = Number(raw);
    if (raw === "" || !Number.isFinite(n))
      return bad(`reward.txt is not a number: ${raw.slice(0, 40)}`);
    const scale = rewardScaleIssue(n);
    if (scale) return bad(scale);
    return { score: n, maxScore: 1, issues: [], invalid: false };
  };
  if (existsSync(json)) {
    let v: unknown;
    try {
      v = JSON.parse(readFileSync(json, "utf8"));
    } catch {
      return bad("reward.json is not valid JSON");
    }
    const t = table(v);
    const keys = Object.keys(t);
    // Benchmarks that report failures of their own infrastructure or grader beside the reward
    // (Embodied First Exam: `infra_error`, `grader_error`): no trustworthy score, not a zero.
    if ((num(t.infra_error) ?? 0) > 0)
      return bad("the benchmark reported an infrastructure error", "infra");
    if ((num(t.grader_error) ?? 0) > 0) return bad("the benchmark reported a grader error");
    const pick = "reward" in t ? t.reward : keys.length === 1 ? t[keys[0] as string] : undefined;
    const n = num(pick);
    if (n !== null) {
      const scale = rewardScaleIssue(n);
      return scale ? bad(scale) : { score: n, maxScore: 1, issues: [], invalid: false };
    }
    // Several named values and no `reward`: Harbor keeps them all; reward.txt names the reward.
    const txtReward = fromTxt();
    if (txtReward) return txtReward;
    return bad(`reward.json has no single numeric reward (keys: ${keys.join(", ")})`);
  }
  return fromTxt() ?? bad("verifier wrote no reward");
}

const REVIEW_SKIP = /^reward\.(json|txt)$/;
/** The test report (Common Test Report Format) a Harbor verifier writes next to its reward. */
const CTRF = /(^|[._-])ctrf\.json$/i;

/**
 * Verifier outputs worth reading on the trial page: the test report first, shown as a checklist,
 * then test output and logs by name.
 */
export function harborReview(verifyOutput: string, sub = "collected"): ScoreReply["review"] {
  const dir = join(verifyOutput, sub, "logs", "verifier");
  const files: NonNullable<ScoreReply["review"]>["files"] = [];
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {}
  names.sort((a, b) => Number(CTRF.test(b)) - Number(CTRF.test(a)) || a.localeCompare(b));
  for (const n of names) {
    const st = statSync(join(dir, n), { throwIfNoEntry: false });
    if (!st?.isFile() || REVIEW_SKIP.test(n)) continue;
    const path = relative(verifyOutput, join(dir, n));
    files.push(
      CTRF.test(n)
        ? { label: "Tests", phase: "verify", path, kind: "tests", fallback: "json" }
        : { label: n === "test-stdout.txt" ? "Test output" : n, phase: "verify", path },
    );
    if (files.length >= 8) break;
  }
  for (const n of ["reward.json", "reward.txt"])
    if (existsSync(join(dir, n)))
      files.push({ label: "Reward", phase: "verify", path: relative(verifyOutput, join(dir, n)) });
  return { files, items: [], details: {} };
}
