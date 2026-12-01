import type { Command } from "commander";
import type { OrbitClient } from "../client/index.ts";
import { CurriculumEvidenceInput, CurriculumInput } from "../contracts/curriculum.ts";
import type { Print } from "./auth.ts";
import { readBounded } from "./task-file.ts";

const jsonFile = (file: string) =>
  JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readBounded(file, 8 * 1024 * 1024)));
export function registerCurriculum(
  bench: Command,
  client: () => Promise<OrbitClient>,
  print: Print,
) {
  const command = bench
    .command("curriculum")
    .description("freeze and compare benchmark orders with continuing RSI evidence");
  command
    .command("list")
    .option("--json", "print JSON")
    .action(async (options: { json?: boolean }) => {
      const plans = await (await client()).curriculum.list();
      print(options.json, plans, () =>
        plans
          .map(
            (p) =>
              `${p.id}  ${p.input.name}  ${p.input.orders.map((o) => o.stages.join(" → ")).join(" | ")}`,
          )
          .join("\n"),
      );
    });
  command
    .command("options")
    .description("list saved report references and admission policies for a plan")
    .action(async () => {
      print(true, await (await client()).curriculum.options(), () => "");
    });
  command
    .command("create <file>")
    .description("freeze a JSON plan; does not start experiments")
    .option("--json", "print JSON")
    .action(async (file: string, options: { json?: boolean }) => {
      const plan = await (await client()).curriculum.create(CurriculumInput.parse(jsonFile(file)));
      print(
        options.json,
        plan,
        () => `${plan.id} · frozen ${plan.digest}\nNext: orbit bench curriculum next ${plan.id}`,
      );
    });
  command
    .command("show <id>")
    .option("--json", "print JSON")
    .action(async (id: string, options: { json?: boolean }) => {
      const view = await (await client()).curriculum.show(id);
      print(options.json, view, () =>
        [
          view.plan.input.name,
          ...view.next.flatMap((n) => [
            `${n.order}/${n.replicate}: ${n.status} · parent ${n.parent.revision} · ${n.benchmark ?? "finals"}`,
            ...n.reasons.map((reason) => `  ${reason}`),
          ]),
          ...view.comparison.map(
            (c) =>
              `${c.order}/${c.replicate} · ${c.benchmark} · ${c.status} · Δ ${c.diff?.mean ?? "unknown"}`,
          ),
        ].join("\n"),
      );
    });
  command
    .command("next <id>")
    .option("--order <id>", "one frozen order")
    .option("--replicate <number>", "one replicate", Number)
    .option("--json", "print frozen inputs")
    .action(async (id: string, options: { json?: boolean; order?: string; replicate?: number }) => {
      if (
        options.replicate !== undefined &&
        (!Number.isSafeInteger(options.replicate) || options.replicate < 1)
      )
        throw new Error("--replicate must be a positive integer");
      const view = await (await client()).curriculum.show(id);
      const next = view.next.filter(
        (n) =>
          (!options.order || n.order === options.order) &&
          (options.replicate === undefined || n.replicate === options.replicate),
      );
      if (!next.length)
        throw new Error(
          "No frozen chain matches the requested order and replicate; use curriculum show to list them.",
        );
      print(options.json, { plan: view.plan, next }, () =>
        next
          .map((n) =>
            [
              `${n.order}/${n.replicate}: ${n.status} · parent ${n.parent.revision}`,
              ...n.reasons,
              ...n.instructions.map((s, i) => `${i + 1}. ${s}`),
            ].join("\n"),
          )
          .join("\n\n"),
      );
    });
  command
    .command("record <id> <file>")
    .description("validate and retain existing editor/job/gate or final evidence")
    .option("--json", "print JSON")
    .action(async (id: string, file: string, options: { json?: boolean }) => {
      const evidence = await (await client()).curriculum.evidence(
        id,
        CurriculumEvidenceInput.parse(jsonFile(file)),
      );
      print(
        options.json,
        evidence,
        () =>
          `${evidence.id} · ${evidence.input.kind === "final" ? "cost accounting" : "round/cost accounting"} ${evidence.complete ? "complete" : "incomplete"} · ${evidence.parent} → ${evidence.endpoint} · ${evidence.accepted} accepted · ${evidence.tokens} measured tokens`,
      );
    });
}
