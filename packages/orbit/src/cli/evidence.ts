import { readFileSync } from "node:fs";
import type { Command } from "commander";
import type { OrbitClient } from "../client/index.ts";
import { EvidenceQuery, type EvidenceQueryInput } from "../contracts/index.ts";
import { compactTable as table } from "./format.ts";
import { collect, integer, resolveCliPath } from "./options.ts";
import { readBounded } from "./task-file.ts";

const MAX_QUERY_BYTES = 4 * 1024 * 1024;

async function readQuery(file: string, input: AsyncIterable<Buffer> = process.stdin) {
  let bytes: Buffer;
  if (file !== "-") bytes = readBounded(file, MAX_QUERY_BYTES);
  else {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of input) {
      size += chunk.length;
      if (size > MAX_QUERY_BYTES)
        throw new Error(`evidence query exceeds ${MAX_QUERY_BYTES} bytes`);
      chunks.push(chunk);
    }
    bytes = Buffer.concat(chunks);
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as EvidenceQueryInput;
}

function lines(path: string): string[] {
  const values = readFileSync(resolveCliPath(path, "input"), "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!values.length) throw new Error(`${path} is empty`);
  return values;
}

export function registerEvidence(program: Command, client: () => Promise<OrbitClient>): void {
  const group = program
    .command("evidence")
    .description("read scores and evidence of a published report revision");
  group
    .command("query [job]")
    .description("one page of samples with scores and requested evidence")
    .option("--input <file>", "read the whole query as JSON from a file or - for stdin")
    .option("--report <revision>", "report revision (default: the latest)", integer)
    .option("--method <name>", "method (repeatable)", collect, [])
    .option("--task <id>", "task (repeatable)", collect, [])
    .option("--tasks-file <path>", "UTF-8 task IDs, one per line")
    .option("--trial <id>", "trial (repeatable)", collect, [])
    .option("--sample <key>", "report sample key (repeatable)", collect, [])
    .option("--valid-only", "only valid evaluations")
    .option("--outcome <result>", "pass (valid full score) or fail (valid, below full)")
    .option(
      "--include <kind>",
      "agent_trajectory, environment_trajectory, solve_feedback, artifacts, verification or usage (repeatable)",
      collect,
      [],
    )
    .option("--content", "inline requested trajectory and solve feedback content")
    .option("--format <format>", "atif or chat-jsonl for inline Agent trajectories", "atif")
    .option("--reasoning <policy>", "raw, summary or none", "summary")
    .option("--sensitive-text <policy>", "reject or redact", "reject")
    .option("--cursor <cursor>", "continue a previous page")
    .option("--limit <n>", "samples per page", integer)
    .option("--json", "print the page as JSON")
    .action(
      async (
        job: string | undefined,
        opts: {
          input?: string;
          report?: number;
          method: string[];
          task: string[];
          tasksFile?: string;
          trial: string[];
          sample: string[];
          validOnly?: boolean;
          outcome?: string;
          include: string[];
          content?: boolean;
          format: string;
          reasoning: string;
          sensitiveText: string;
          cursor?: string;
          limit?: number;
          json?: boolean;
        },
        command: Command,
      ) => {
        if (opts.input !== undefined) {
          if (job) throw new Error("give the job either as argument or in --input");
          const mixed = Object.keys(opts).some(
            (key) =>
              !["input", "cursor", "limit", "json"].includes(key) &&
              command.getOptionValueSource(key) === "cli",
          );
          if (mixed)
            throw new Error(
              "--input supplies the whole query. Only --cursor, --limit and --json can be used with it.",
            );
        }
        const pagination = {
          ...(opts.cursor === undefined ? {} : { cursor: opts.cursor }),
          ...(opts.limit === undefined ? {} : { limit: opts.limit }),
        };
        const query = EvidenceQuery.parse(
          opts.input !== undefined
            ? { ...(await readQuery(opts.input)), ...pagination }
            : {
                job,
                ...(opts.report === undefined ? {} : { reportRevision: opts.report }),
                methods: opts.method,
                tasks: [
                  ...opts.task,
                  ...(opts.tasksFile !== undefined ? lines(opts.tasksFile) : []),
                ],
                trials: opts.trial,
                samples: opts.sample,
                validOnly: opts.validOnly,
                outcome: opts.outcome,
                include: opts.include,
                content: opts.content,
                format: opts.format,
                reasoning: opts.reasoning,
                sensitiveText: opts.sensitiveText,
                ...pagination,
              },
        );
        const page = await (await client()).queryEvidence(query);
        if (opts.json) {
          console.log(JSON.stringify(page));
          return;
        }
        const excluded = Object.entries(page.counts.excluded)
          .map(([why, n]) => `${why} ${n}`)
          .join(", ");
        console.log(
          `Job ${page.job} · report r${page.reportRevision} · ${page.metric} · ${page.counts.matched}/${page.counts.planned} samples${excluded ? ` (excluded: ${excluded})` : ""}`,
        );
        console.log(
          table([
            ["#", "TASK", "METHOD", "SAMPLE", "EVALUATION", "RESULT", "VALUE", ...query.include],
            ...page.samples.map((s) => [
              String(s.position),
              s.task,
              s.method,
              s.sampleRef ?? String(s.seed ?? ""),
              s.evaluation,
              s.outcome ?? s.unclassified ?? "",
              s.value === null ? "" : String(s.value),
              ...query.include.map((kind) => {
                const unpinned =
                  kind === "environment_trajectory" &&
                  s.evidence[kind]?.files.some((file) => file.pinned === false);
                return (s.evidence[kind]?.status ?? "") + (unpinned ? " (unpinned)" : "");
              }),
            ]),
          ]),
        );
        if (page.nextCursor) {
          let report = "";
          if (query.reportRevision === undefined) {
            if (opts.input === undefined) report = ` --report ${page.reportRevision}`;
            else
              console.log(
                `Set "reportRevision" to ${page.reportRevision} in the input JSON to keep this revision.`,
              );
          }
          console.log(`Next page: --cursor ${page.nextCursor}${report}`);
        }
      },
    );
}
