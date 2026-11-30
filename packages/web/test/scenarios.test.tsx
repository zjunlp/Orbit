import type { ScenarioCalibration, ScenarioPreview } from "@zjunlp/orbit/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import {
  persistScenarioCompletion,
  ScenarioBuilder,
  ScenarioCalibrationPanel,
  ScenarioPreviewPanel,
  scenarioFormError,
} from "../src/pages/bench/ScenarioBuilder.tsx";

vi.mock("../src/lib/router.ts", () => ({ onLinkClick: vi.fn() }));

it("retains asynchronous completion after unmount without overwriting a newer draft", () => {
  const key = "orbit.scenario-builder.v1";
  const saved: Parameters<typeof persistScenarioCompletion>[0] = {
    form: {
      mode: "template",
      difficulty: "filter",
      tasks: 1,
      rows: 5,
      seed: 1,
      image: "python:3.12-slim",
      name: "practice",
      directory: "/tmp/practice",
      json: "",
    },
    created: null,
    job: "",
  };
  const values = new Map([[key, JSON.stringify(saved)]]);
  const storage = {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => {
      values.set(name, value);
    },
  };
  expect(persistScenarioCompletion(saved, { job: "submitted-job" }, storage)).toBe(true);
  expect(JSON.parse(storage.getItem(key) ?? "{}").job).toBe("submitted-job");
  values.set(key, JSON.stringify({ ...saved, form: { ...saved.form, seed: 2 } }));
  expect(persistScenarioCompletion(saved, { job: "stale-job" }, storage)).toBe(false);
  expect(JSON.parse(storage.getItem(key) ?? "{}").form.seed).toBe(2);
  expect(JSON.parse(storage.getItem(key) ?? "{}").job).toBe("");
});

it("offers a practical generator without requiring JSON authoring", () => {
  const html = renderToStaticMarkup(<ScenarioBuilder />);
  expect(html).toContain("Generate tasks");
  expect(html).toContain("Practice skill");
  expect(html).toContain("Resolve updates and aggregate a ledger");
  expect(html).toContain("Preview tasks");
  expect(html).toContain("parent directory must exist");
  expect(html).toContain("Import Agent definition");
  expect(scenarioFormError({ name: "practice", directory: "/tmp/new" })).toBeNull();
  expect(scenarioFormError({ name: "../bad", directory: "/tmp/new" })).not.toBeNull();
  expect(scenarioFormError({ name: "practice", directory: "relative" })).not.toBeNull();
});

it("previews tasks and explains what the solver and verifier receive", () => {
  const preview = {
    taskCount: 1,
    inputFiles: 1,
    checks: 1,
    digest: "a".repeat(64),
    draft: {
      title: "Practice",
      tasks: [
        {
          id: "one",
          title: "Resolve updates",
          instruction: "Use the latest revision",
          inputs: [{ path: "records.json", content: "[]" }],
          expected: [{ path: "result.json", format: "json", content: "[]" }],
        },
      ],
    },
  } as unknown as ScenarioPreview;
  const html = renderToStaticMarkup(<ScenarioPreviewPanel preview={preview} />);
  expect(html).toContain("Use the latest revision");
  expect(html).toContain("1 tasks");
  expect(html).toContain("independent verifier");
});

it("keeps incomplete checks pending and describes passed checks as sampled", () => {
  const result: ScenarioCalibration = {
    job: "job",
    benchmark: "practice",
    phase: "running",
    passed: false,
    checks: [
      {
        name: "wrong outputs are rejected",
        result: "failed",
        detail: "controls still running",
        trials: [],
      },
    ],
  };
  const running = renderToStaticMarkup(<ScenarioCalibrationPanel result={result} />);
  expect(running).toContain("pending");
  expect(running).toContain("Waiting for all controls");
  expect(running).not.toContain("Calibration needs attention");
  expect(
    renderToStaticMarkup(
      <ScenarioCalibrationPanel result={{ ...result, phase: "done", passed: true }} />,
    ),
  ).toContain("Sampled calibration passed");
});
