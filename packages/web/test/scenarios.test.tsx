import type {
  ScenarioCalibration,
  ScenarioCreated,
  ScenarioInspection,
  ScenarioPreview,
} from "@zjunlp/orbit/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import {
  latestScenarioJob,
  persistScenarioCompletion,
  ScenarioBuilder,
  ScenarioCalibrationPanel,
  ScenarioPreviewPanel,
  ScenarioProgress,
  scenarioFormError,
  scenarioPackageForm,
  scenarioVersionDraft,
} from "../src/pages/bench/ScenarioBuilder.tsx";
import { scenarioInspectionIssue } from "../src/pages/bench/ScenarioPackageInspector.tsx";

vi.mock("../src/lib/router.ts", () => ({
  onLinkClick: vi.fn(),
  useLocation: () => ({
    path: "/evolution",
    query: new URLSearchParams("tab=scenarios"),
    hash: "",
  }),
  setQuery: vi.fn(),
}));

it("adopts the inspected package's actual contents and rejects mixed package identities", () => {
  const digest = "a".repeat(64);
  const inspection = {
    scenario: {
      name: "recovered-practice",
      directory: "/tmp/recovered",
      digest,
      image: "sha256:pinned",
      definition: {
        name: "recovered-practice",
        path: "/tmp/recovered",
        adapter: "scenario",
        config: { digest },
      },
      files: [],
      nextSteps: [],
    },
    preview: {
      digest,
      taskCount: 1,
      inputFiles: 1,
      checks: 1,
      draft: {
        title: "Actual package",
        image: "sha256:pinned",
        tasks: [],
        provenance: { kind: "authored", note: "Recovered fixture" },
      },
    },
  } as unknown as ScenarioInspection;
  expect(scenarioInspectionIssue(inspection)).toBeNull();
  const form = scenarioPackageForm(inspection);
  expect(form.mode).toBe("import");
  expect(form.name).toBe(inspection.scenario.name);
  expect(form.directory).toBe(inspection.scenario.directory);
  expect(JSON.parse(form.json)).toEqual(inspection.preview.draft);
  for (const edit of [
    (value: ScenarioInspection) => {
      value.preview.digest = "b".repeat(64);
    },
    (value: ScenarioInspection) => {
      value.preview.draft.image = "another-image";
    },
    (value: ScenarioInspection) => {
      value.scenario.definition.name = "another-name";
    },
    (value: ScenarioInspection) => {
      value.scenario.definition.path = "/tmp/another";
    },
    (value: ScenarioInspection) => {
      value.scenario.definition.adapter = "another-adapter";
    },
    (value: ScenarioInspection) => {
      value.scenario.definition.config = { digest: "b".repeat(64) };
    },
  ]) {
    const mixed = structuredClone(inspection);
    edit(mixed);
    expect(scenarioInspectionIssue(mixed)).toContain("inconsistent package identities");
  }
});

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

it("restores authoritative calibration without accepting a stale version or overwriting a new job", () => {
  const expected = {
    form: {} as Parameters<typeof persistScenarioCompletion>[0]["form"],
    created: { name: "practice", digest: "v1" } as ScenarioCreated,
    job: "old-passed",
  };
  const history = {
    benchmark: "practice",
    digest: "v1",
    latest: {
      job: "new-failed",
      phase: "done",
      passed: false,
      checks: [],
      benchmark: "practice",
      digest: "v1",
    } as ScenarioCalibration,
  };
  expect(latestScenarioJob(history, expected, expected)).toBe("new-failed");
  expect(latestScenarioJob({ ...history, latest: null }, expected, expected)).toBe("");
  expect(
    latestScenarioJob(history, expected, { ...expected, job: "just-submitted" }),
  ).toBeUndefined();
  expect(
    latestScenarioJob(history, expected, {
      ...expected,
      created: { ...expected.created, digest: "v2" },
    }),
  ).toBeUndefined();
  expect(latestScenarioJob({ ...history, digest: "v2" }, expected, expected)).toBeUndefined();
  expect(latestScenarioJob(history, expected, { ...expected, created: null })).toBeUndefined();
});

it("offers a practical generator without requiring JSON authoring", () => {
  const html = renderToStaticMarkup(<ScenarioBuilder />);
  expect(html).toContain("Generate tasks");
  expect(html).toContain("Practice skill");
  expect(html).toContain("Resolve updates and aggregate a ledger");
  expect(html).toContain("Preview tasks");
  expect(html).toContain("parent directory must exist");
  expect(html).toContain("Import Agent definition");
  expect(html).toContain("Scenario progress");
  expect(html).toContain('aria-current="step"');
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
  expect(html).toContain("</strong> tasks");
  expect(html).toContain("independent verifier");
});

it("copies a frozen version into a new draft while retaining its parent and source references", () => {
  const preview = {
    draft: {
      title: "Practice",
      image: "sha256:image",
      tasks: [],
      provenance: { kind: "template", note: "Authored fixture", sources: ["source-fixture"] },
    },
  } as unknown as ScenarioPreview;
  const parent = {
    name: "practice-v2",
    directory: "/tmp/practice",
    digest: "parent-digest",
  } as ScenarioCreated;
  const form = scenarioVersionDraft(preview, parent, ["practice-v2", "practice-v3"]);
  expect(form.name).toBe("practice-v4");
  expect(form.directory).toBe("/tmp/practice-v4");
  expect(form.mode).toBe("import");
  expect(JSON.parse(form.json).provenance).toEqual({
    kind: "authored",
    note: "Authored fixture",
    sources: ["source-fixture"],
    parentDigest: "parent-digest",
  });
  expect(preview.draft.provenance.kind).toBe("template");
  expect(preview.draft.provenance.parentDigest).toBeUndefined();
});

it("keeps calibration as the current step until sampled checks pass", () => {
  const checking = renderToStaticMarkup(<ScenarioProgress step={2} />);
  expect(checking).toMatch(/aria-current="step"[^>]*>.*?Register &amp; check/);
  const ready = renderToStaticMarkup(<ScenarioProgress step={3} />);
  expect(ready).toMatch(/aria-current="step"[^>]*>.*?Use scenario/);
});

it("keeps the imported JSON control label separate from its reference contents", () => {
  vi.stubGlobal("sessionStorage", {
    getItem: () =>
      JSON.stringify({
        form: { mode: "import", name: "practice", json: '{"title":"Existing version"}' },
        created: null,
        job: "",
      }),
  });
  try {
    const html = renderToStaticMarkup(<ScenarioBuilder />);
    expect(html).toContain('<label for="scenario-json">Scenario JSON</label>');
    expect(html).toContain('<textarea id="scenario-json"');
    expect(html).toContain("Import JSON file");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("keeps incomplete checks pending and describes passed checks as sampled", () => {
  const result: ScenarioCalibration = {
    job: "job",
    benchmark: "practice",
    digest: "a".repeat(64),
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
