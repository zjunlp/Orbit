// What a Harbor verifier's output means as a score, for both runtimes: the reward (`reward.json`
// or `reward.txt`), failures of the benchmark's own infrastructure or grader reported beside it,
// and upstream faults in the verifier log. The official runtime reads the same files from the Trial.
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { FailureKind } from "../../../contracts/index.ts";
import type { ScoreReply } from "../handlers.ts";
import { num, table } from "./task.ts";

/**
 * Harbor rewards are fractions of the full reward. A reward outside [0, 1] has no scale Orbit can
 * report (5 would read as 500%), so it is not a score.
 */
export function rewardScaleIssue(reward: number): string | null {
  return reward < 0 || reward > 1
    ? `the reward ${reward} is outside [0, 1]; the task declares no scale Orbit can report`
    : null;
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
