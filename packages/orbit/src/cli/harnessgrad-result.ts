import { Readable } from "node:stream";
import type { Command } from "commander";
import { z } from "zod";
import { ApiError, type OrbitClient } from "../client/index.ts";
import { isTerminal } from "../contracts/index.ts";

const ObjectValue = z.record(z.string(), z.unknown());
const MAX_RESULT_BYTES = 16 * 1024 * 1024;
const curvePath = (path: string) => /^harnessgrad\/runs\/[^/\\]+\/curve\.jsonl$/.test(path);

async function artifact(c: OrbitClient, id: string, path: string): Promise<Buffer | null> {
  let response: Response;
  try {
    response = await c.file(id, path);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
  if (!response.body) throw new Error(`artifact has no body: ${path}`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of Readable.fromWeb(response.body)) {
    size += chunk.length;
    if (size > MAX_RESULT_BYTES)
      throw new Error(`result exceeds 16 MiB; stream it with orbit artifact ${id} ${path}`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function harnessgradResult(c: OrbitClient, id: string) {
  const run = await c.get(id);
  if (run.spec.tags.integration !== "harnessgrad")
    throw new Error(`${id} is not an Orbit HarnessGrad run`);
  const decode = (bytes: Buffer) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const raw = await artifact(c, id, "harnessgrad/execution.json");
  const execution = raw ? ObjectValue.parse(JSON.parse(decode(raw))) : null;
  if (execution && (execution.schema !== "orbit.harnessgrad/1" || execution.orbit_run_id !== id))
    throw new Error(
      "HarnessGrad execution receipt has an unsupported schema or mismatched Orbit run ID",
    );
  let path: string | null = null;
  if (execution?.curve !== undefined) {
    if (typeof execution.curve !== "string" || !curvePath(execution.curve))
      throw new Error("HarnessGrad execution receipt contains an invalid curve path");
    path = execution.curve;
  } else if (execution) {
    const listing = await c.artifacts(id);
    if (listing.truncated)
      throw new Error(
        "legacy artifact listing was truncated; select the native curve with orbit artifact",
      );
    const curves = listing.files.filter((file) => curvePath(file.path));
    if (curves.length > 1)
      throw new Error("multiple native curves found; select one with orbit artifact");
    path = curves[0]?.path ?? null;
  }
  const bytes = path ? await artifact(c, id, path) : null;
  const partial = Boolean(bytes?.length && !isTerminal(run.state) && bytes.at(-1) !== 10);
  const completeBytes = bytes && partial ? bytes.subarray(0, bytes.lastIndexOf(10) + 1) : bytes;
  const points: Record<string, unknown>[] = [];
  if (completeBytes) {
    for (const [index, line] of decode(completeBytes).split("\n").entries()) {
      if (!line.trim()) continue;
      try {
        points.push(ObjectValue.parse(JSON.parse(line)));
      } catch {
        throw new Error(
          `invalid native curve at line ${index + 1}; inspect it with orbit artifact ${id} ${path}`,
        );
      }
    }
  }
  return {
    schema: "orbit.harnessgrad-result/1",
    run: {
      id: run.id,
      state: run.state,
      cleanup: run.cleanup,
      exitCode: run.exitCode,
      reason: run.reason,
    },
    execution,
    curve: { path, available: bytes !== null, partial, points },
  };
}

export function registerHarnessgradResult(
  program: Command,
  client: () => Promise<OrbitClient>,
): void {
  program
    .command("harnessgrad-result")
    .description("read native HarnessGrad curves using only the Orbit run ID")
    .argument("<id>")
    .option("--json", "print execution status, native receipt and unmodified curve points")
    .action(async (id: string, o: { json?: boolean }) => {
      const result = await harnessgradResult(await client(), id);
      if (o.json) return console.log(JSON.stringify(result, null, 2));
      console.log(`${result.run.id}  ${result.run.state}  cleanup: ${result.run.cleanup}`);
      if (result.run.reason) console.log(result.run.reason);
      if (!result.curve.available)
        return console.log(
          "No native curve is available; inspect orbit logs for readiness or execution details.",
        );
      console.log(`native curve: ${result.curve.path}`);
      console.log("round\tscore\tinvalid\tlabel");
      for (const point of result.curve.points)
        console.log(
          [point.round ?? "?", point.score ?? "?", point.n_invalid ?? "?", point.label ?? ""].join(
            "\t",
          ),
        );
      if (result.curve.partial)
        console.log("The current partial curve line is still being written.");
    });
}
