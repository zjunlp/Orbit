import { createHash } from "node:crypto";
import { ScenarioDraft, type ScenarioTask, ScenarioTemplate } from "../contracts/scenarios.ts";

export function generateScenario(input: unknown): ScenarioDraft {
  const settings = ScenarioTemplate.parse(input);
  const tasks: ScenarioTask[] = [];
  const labels = {
    filter: "Filter records",
    deduplicate: "Reconcile duplicate records",
    aggregate: "Aggregate a changing ledger",
  };
  const integer = (task: number, row: number, field: string) =>
    createHash("sha256")
      .update(`${settings.seed}/${task}/${row}/${field}`)
      .digest()
      .readUInt32BE(0);
  for (let task = 0; task < settings.tasks; task++) {
    const threshold = 20 + (integer(task, 0, "threshold") % 40);
    const records = Array.from({ length: settings.rows }, (_, row) => ({
      id: `item-${String(settings.difficulty === "filter" ? row : row % Math.max(3, Math.floor(settings.rows / 2))).padStart(3, "0")}`,
      revision: row,
      category: ["north", "south", "west"][integer(task, row, "category") % 3] as string,
      amount: integer(task, row, "amount") % 100,
      status: integer(task, row, "status") % 4 === 0 ? "inactive" : "active",
    }));
    const latest = new Map(records.map((record) => [record.id, record]));
    const selected = [...latest.values()]
      .filter((record) => record.status === "active" && record.amount >= threshold)
      .sort((a, b) => a.id.localeCompare(b.id));
    const aggregate = Object.fromEntries(
      ["north", "south", "west"].map((category) => [
        category,
        selected.filter((r) => r.category === category).reduce((sum, r) => sum + r.amount, 0),
      ]),
    );
    const expected =
      settings.difficulty === "aggregate"
        ? aggregate
        : selected.map(({ id, amount }) => ({ id, amount }));
    const steps = [
      "Read records.json from /scenario/input.",
      ...(settings.difficulty === "filter"
        ? []
        : [
            "For each id, retain only the record with the greatest revision. Apply this rule before filtering; an inactive latest revision removes the older active record.",
          ]),
      `Keep records whose status is active and whose amount is at least ${threshold}.`,
      settings.difficulty === "aggregate"
        ? "Sum amount by category and write a JSON object with exactly the north, south and west keys, including zero totals."
        : "Write a JSON array of objects containing exactly id and amount, sorted by id ascending.",
      "Save the result as $ORBIT_OUTPUT/result.json. Do not modify the input records.",
    ];
    tasks.push({
      id: `case-${String(task + 1).padStart(3, "0")}`,
      title: `${labels[settings.difficulty]} ${task + 1}`,
      instruction: steps.join("\n"),
      inputs: [{ path: "records.json", content: `${JSON.stringify(records, null, 2)}\n` }],
      expected: [
        { path: "result.json", format: "json", content: `${JSON.stringify(expected, null, 2)}\n` },
      ],
    });
  }
  return ScenarioDraft.parse({
    version: 1,
    title: labels[settings.difficulty],
    description:
      "Generated file-processing practice tasks with deterministic independent output checks. Held-out benchmarks are needed to measure transfer.",
    image: settings.image,
    tasks,
    provenance: {
      kind: "template",
      note: `data-processing/v1 ${JSON.stringify(settings)}`,
      sources: [],
    },
  });
}
