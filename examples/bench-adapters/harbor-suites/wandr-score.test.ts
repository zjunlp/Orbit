import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { ScoreResult } from "../../../packages/orbit/src/contracts/index.ts";
import { stageWandrTask, suiteAdapter, suiteScore } from "./adapter.ts";

const root = mkdtempSync(join(tmpdir(), "orbit-wandr-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const write = (path: string, content: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
};

it("keeps all WANDR metrics and refuses missing, inconsistent and failed judgements", () => {
  const output = join(root, "wandr");
  const dir = join(output, "after/logs/verifier");
  const values = Object.fromEntries(
    [
      "soft_precision",
      "soft_recall",
      "soft_f1",
      "hard_precision",
      "hard_recall",
      "hard_f1",
    ].flatMap((metric) => ["full", "retrieval"].map((lineage) => [`${metric}_${lineage}`, 0.25])),
  );
  write(join(dir, "reward.json"), JSON.stringify({ ...values, reward: 0.25 }));
  const result = ScoreResult.parse(suiteScore("wandr", dir, { score: 0.25, invalid: false }));
  expect(result).toMatchObject({ score: 0.25, invalid: false, metrics: { soft_recall_full: 25 } });
  expect(Object.keys(result.metrics ?? {})).toHaveLength(12);
  write(join(dir, "reward.json"), JSON.stringify({ reward: 0 }));
  expect(suiteScore("wandr", dir, { score: 0.25, invalid: false }).invalid).toBe(true);
  write(join(dir, "reward.json"), JSON.stringify({ ...values, reward: 0.5 }));
  expect(suiteScore("wandr", dir, { score: 0.25, invalid: false }).invalid).toBe(true);
  write(join(dir, "reward.json"), JSON.stringify({ ...values, reward: 0.25 }));
  write(join(dir, "error.json"), '{"error":"API failed"}');
  expect(suiteScore("wandr", dir, { score: 0.25, invalid: false }).score).toBeNull();
});

it("preserves invalid Trials and checks the native FrontierSWE verdict on official evidence", () => {
  const dir = join(root, "harbor/t/verifier");
  const failure = { score: null, invalid: true, issues: ["stopped"] };
  write(join(dir, "reward.json"), JSON.stringify({ valid: 0, reward: 0 }));
  for (const suite of ["frontierswe", "wandr"])
    expect(suiteScore(suite, dir, failure)).toBe(failure);
  const base = {
    score: 0,
    invalid: false,
    review: { files: [], items: [], details: { taskDigest: "abc" } },
  };
  expect(suiteScore("frontierswe", dir, base)).toMatchObject({
    score: null,
    invalid: true,
    review: base.review,
  });
  write(join(dir, "reward.json"), JSON.stringify({ valid: 1, reward: 0 }));
  expect(suiteScore("frontierswe", dir, base)).toEqual(base);
  write(join(dir, "reward.json"), JSON.stringify({ valid: 1, reward: 1 }));
  expect(suiteScore("frontierswe", dir, base).invalid).toBe(true);
});

it("accepts only pinned WANDR images and leaves the source task unchanged", () => {
  const source = join(root, "source");
  const raw = "[environment]\ncpus = 2\n";
  const image = `sha256:${"b".repeat(64)}`;
  write(join(source, "t/task.toml"), raw);
  const path = stageWandrTask(source, join(root, "staging"), "t", image);
  expect(readFileSync(join(path, "t/task.toml"), "utf8")).toBe(
    `[environment]\ndocker_image = "${image}"\ncpus = 2\n`,
  );
  expect(readFileSync(join(source, "t/task.toml"), "utf8")).toBe(raw);
  for (const config of [
    { suite: "wandr", runtime: "official", image: "latest" },
    { suite: "frontierswe", runtime: "official", image },
  ])
    expect(() => suiteAdapter.tasks({ benchmark: { config } } as never)).toThrow(/immutable local/);
  for (const runtime of ["orbit", undefined]) {
    const config = { suite: "wandr", runtime, image, harborPython: "/fixture/python" };
    expect(() => suiteAdapter.tasks({ benchmark: { config } } as never)).toThrow(
      /runtime=official/,
    );
  }
});
