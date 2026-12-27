import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Command } from "commander";
import {
  ApiError,
  artifactPathParts,
  type OrbitClient,
  submissionRejected,
} from "../client/index.ts";
import {
  Folder,
  RunSubmissionFailure,
  RunSubmissionPlan,
  RunSubmissionRequestId,
  RunSubmissionSpec,
} from "../contracts/index.ts";
import { contentDigest } from "../lib/content-digest.ts";
import { outputFile, prepareOutputFile } from "./options.ts";
import { preflight, waitAll } from "./run.ts";
import { parseJson, readInput } from "./task-file.ts";

const MAX_SPEC_BYTES = 1024 * 1024;

export async function readRunSpec(file: string, input: AsyncIterable<Buffer> = process.stdin) {
  const bytes = await readInput(file, "Run spec", MAX_SPEC_BYTES, input);
  return RunSubmissionSpec.strict().parse(parseJson("Run spec", bytes));
}

export async function downloadArtifact(
  client: () => Promise<OrbitClient>,
  id: string,
  path: string,
  dest?: string,
) {
  artifactPathParts(path);
  using scope = new DisposableStack();
  const save = prepareOutputFile(scope, dest, "new");
  const response = await (await client()).file(id, path);
  if (!response.body) throw new Error("artifact response has no body");
  if (!save) return pipeline(Readable.fromWeb(response.body), process.stdout);
  try {
    await save(response.body);
  } catch (error) {
    await response.body.cancel().catch(() => {});
    throw error;
  }
}

export function registerSubmission(program: Command, client: () => Promise<OrbitClient>): void {
  program
    .command("submit")
    .description("submit a RunSpec JSON file (- reads stdin); paths refer to the daemon host")
    .argument("<spec>")
    .option("-f, --folder <path>", "file the run in this logical folder")
    .option("--request-id <uuid>", "recoverable identity; retry only with identical inputs")
    .option(
      "--plan",
      "normalize and fingerprint the complete submission without contacting the daemon",
    )
    .option("--check", "check without submitting")
    .option("-w, --wait", "wait for execution and cleanup")
    .option("--json", "print JSON")
    .action(
      async (
        file: string,
        o: {
          folder?: string;
          requestId?: string;
          plan?: boolean;
          check?: boolean;
          wait?: boolean;
          json?: boolean;
        },
      ) => {
        let submitting = false;
        try {
          if (o.plan && (o.check || o.wait))
            throw new Error("--plan cannot be combined with --check or --wait");
          const requestId = RunSubmissionRequestId.optional().parse(o.requestId);
          const folder = Folder.parse(o.folder ?? "");
          const spec = await readRunSpec(file);
          if (o.plan) {
            console.log(
              JSON.stringify(
                RunSubmissionPlan.parse({
                  spec,
                  folder,
                  payloadDigest: contentDigest({ spec, folder }),
                }),
                null,
                2,
              ),
            );
            return;
          }
          const c = await client();
          if (!(await preflight(c, spec, o))) {
            if (!o.check && o.json)
              console.log(
                JSON.stringify(
                  RunSubmissionFailure.parse({
                    error: {
                      kind: "rejected",
                      message: "submission preflight failed",
                    },
                  }),
                ),
              );
            return;
          }
          submitting = true;
          const run = await c.submit(requestId ? { requestId, spec } : spec, folder);
          if (o.wait) {
            console.error(`submitted ${run.id}; waiting for execution and cleanup`);
            return waitAll(c, [run.id], Boolean(o.json), true);
          }
          console.log(o.json ? JSON.stringify(run, null, 2) : `${run.id}  ${run.state}`);
        } catch (error) {
          if (!o.json) throw error;
          const status = error instanceof ApiError ? error.status : undefined;
          const rejected = !submitting || submissionRejected(status);
          console.log(
            JSON.stringify(
              RunSubmissionFailure.parse({
                error: {
                  kind: rejected ? "rejected" : "uncertain",
                  message: error instanceof Error ? error.message : String(error),
                  ...(status === undefined ? {} : { status }),
                },
              }),
            ),
          );
          process.exitCode = 1;
        }
      },
    );

  program
    .command("artifacts")
    .description("list a run's archived output files")
    .argument("<id>")
    .option("--json", "print JSON")
    .action(async (id: string, o: { json?: boolean }) => {
      const result = await (await client()).artifacts(id);
      if (o.json) console.log(JSON.stringify(result, null, 2));
      else {
        for (const file of result.files) console.log(`${file.bytes}\t${file.path}`);
        if (result.truncated) console.error("artifact listing truncated");
      }
    });

  program
    .command("artifact")
    .description("read an output file through the API (binary stdout, or a new local file)")
    .argument("<id>")
    .argument("<path>", "path from orbit artifacts")
    .option("-o, --output <file>", "save to a new file; refuses to overwrite", outputFile)
    .action(async (id: string, path: string, o: { output?: string }) => {
      await downloadArtifact(client, id, path, o.output);
    });
}
