import { randomUUID } from "node:crypto";
import type { Command } from "commander";
import type { OrbitClient } from "../client/index.ts";
import { isTerminal, type Run, WarmLogQuery } from "../contracts/index.ts";
import type { Print } from "./auth.ts";
import { num } from "./options.ts";
import { addRunOptions, buildSpec, preflight, type RunOpts, runRequestId } from "./run.ts";

function summary(run: Run): string {
  const steps = run.warm?.steps ?? [];
  return [
    `${run.id}: ${run.state}${run.warm?.closing ? " (closing)" : ""}`,
    `Container: ${run.containerId ?? "not started"}; lease: ${run.lease?.state ?? "pending"}`,
    ...steps.map(
      (s) =>
        `${s.index + 1}. ${s.name ? `${s.name} [${s.requestId}]` : s.requestId}: ${s.state}${s.reason ? ` (${s.reason})` : ""} · output/${s.output}`,
    ),
  ].join("\n");
}

async function waitStep(client: OrbitClient, id: string, requestId: string): Promise<Run> {
  for (;;) {
    const run = await client.warm(id);
    const step = run.warm?.steps.find((item) => item.requestId === requestId);
    if (isTerminal(run.state) || (step && !["pending", "running"].includes(step.state))) {
      if (step?.state !== "succeeded") process.exitCode = 1;
      return run;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

export function registerWarm(
  program: Command,
  client: () => Promise<OrbitClient>,
  print: Print,
): void {
  const warm = program
    .command("warm")
    .description("reuse one Docker development environment for serial commands");
  addRunOptions(
    warm.command("create").argument("[command...]", "initial command; defaults to true"),
  )
    .option("--request-id <uuid>", "recover this exact environment creation across retries")
    .option("--idle-timeout <min>", "close after this many idle minutes", num, 10)
    .option("--initial-timeout <min>", "initial command timeout", num, 10)
    .option("--max-steps <n>", "maximum serial commands", num, 64)
    .action(
      async (
        command: string[],
        o: RunOpts & { idleTimeout: number; maxSteps: number; initialTimeout: number },
      ) => {
        const requestId = runRequestId(o);
        if (o.smoke)
          throw new Error(
            "warm create does not support --smoke; check the image in an ordinary Run first",
          );
        const c = await client();
        const spec = {
          ...(await buildSpec(o, command.length ? command : ["true"])),
          timeoutMin: o.timeout ?? 120,
          warm: {
            idleTimeoutMin: o.idleTimeout,
            maxSteps: o.maxSteps,
            initialStepTimeoutMin: o.initialTimeout,
          },
        };
        if (!requestId && !(await preflight(c, spec, o))) return;
        const submitted = await c.submit(requestId ? { requestId, spec } : spec, o.folder);
        const run = o.wait ? await waitStep(c, submitted.id, "initial") : submitted;
        print(o.json, run, () => summary(run));
      },
    );
  warm
    .command("show")
    .argument("<run>")
    .option("--json", "print JSON")
    .action(async (id: string, o: { json?: boolean }) => {
      const run = await (await client()).warm(id);
      print(o.json, run, () => summary(run));
    });
  warm
    .command("step")
    .argument("<run>")
    .argument("<command...>")
    .option("--request-id <id>", "idempotency key; reuse it when checking an uncertain submission")
    .option("--name <name>", "candidate or iteration label")
    .option("--reset-workspace", "restore /workspace from its initial snapshot before this step")
    .option("--timeout <min>", "step execution timeout", num, 10)
    .option("--wait", "wait for this command to finish, keeping the environment alive")
    .option("--json", "print JSON")
    .action(
      async (
        id: string,
        command: string[],
        o: {
          requestId?: string;
          name?: string;
          resetWorkspace?: boolean;
          timeout: number;
          wait?: boolean;
          json?: boolean;
        },
      ) => {
        const c = await client();
        const requestId = o.requestId ?? randomUUID();
        const submitted = await c.warmStep(id, {
          requestId,
          name: o.name,
          command,
          resetWorkspace: o.resetWorkspace ?? false,
          timeoutMin: o.timeout,
        });
        const run = o.wait ? await waitStep(c, id, requestId) : submitted;
        print(o.json, run, () => summary(run));
      },
    );
  warm
    .command("logs")
    .argument("<run>")
    .argument("[request-id]", "step request ID", "initial")
    .option("--tail <bytes>", "start this many bytes before the end", num)
    .option("--offset <bytes>", "start at this byte offset (negative reads from the end)", num)
    .option("--limit <bytes>", "maximum window size, up to 1048576 bytes", num, 64 * 1024)
    .option("--json", "print JSON")
    .action(
      async (
        id: string,
        requestId: string,
        o: { tail?: number; offset?: number; limit: number; json?: boolean },
      ) => {
        if (o.tail !== undefined && o.offset !== undefined)
          throw new Error("--tail and --offset cannot be combined");
        if (o.tail !== undefined && (!Number.isSafeInteger(o.tail) || o.tail <= 0))
          throw new Error("--tail must be a positive integer");
        const query = WarmLogQuery.parse({ offset: o.tail ? -o.tail : o.offset, limit: o.limit });
        const log = await (await client()).warmLog(id, requestId, query);
        print(o.json, log, () =>
          log.truncated || !log.eof
            ? `${log.text}\n[bytes ${log.offset}-${log.next} of ${log.size}${log.eof ? "" : "; more bytes may be available or the log is still open"}]`
            : log.text,
        );
      },
    );
  warm
    .command("export-bundle")
    .description("capture current bundle bytes in a new directory for independent evaluation")
    .argument("<run>")
    .argument("<request-id>")
    .option("--path <directory>", "relative directory inside the command's ORBIT_OUTPUT", "bundle")
    .requiredOption("--out <directory>", "new absolute directory outside Orbit home and data")
    .option("--expect-digest <sha256>", "refuse if the current method bundle digest differs")
    .option("--json", "print JSON")
    .action(
      async (
        id: string,
        requestId: string,
        o: { path: string; out: string; expectDigest?: string; json?: boolean },
      ) => {
        const result = await (await client()).exportWarmBundle(id, requestId, {
          path: o.path,
          out: o.out,
          expectedDigest: o.expectDigest,
        });
        print(
          o.json,
          result,
          () =>
            `${result.directory}\nBundle SHA-256: ${result.bundleDigest}\nCaptured at ${result.capturedAt}; ${result.files} files, ${result.bytes} bytes.\nReceipt: ${result.manifest}\nDevelopment capture only. Run gate check-bundle with your policy, then evaluate independently.`,
        );
      },
    );
  warm
    .command("exports")
    .description(
      "list saved candidate receipts from this Run's history without reading their files",
    )
    .argument("<run>")
    .option("--limit <count>", "number of entries (1–100)", num, 50)
    .option("--before <sequence>", "read entries older than this event sequence", num)
    .option("--json", "print JSON")
    .action(async (id: string, o: { limit: number; before?: number; json?: boolean }) => {
      const result = await (await client()).warmBundleExports(id, {
        limit: o.limit,
        before: o.before,
      });
      print(o.json, result, () =>
        [
          ...result.entries.map((entry) =>
            entry.receipt
              ? `#${entry.seq} ${entry.receipt.capturedAt} · ${entry.receipt.requestId} · ${entry.receipt.directory}\n  ${entry.receipt.bundleDigest}`
              : `#${entry.seq} ${entry.at} · legacy receipt: ${entry.message}`,
          ),
          ...(result.entries.length ? [] : ["No saved candidates recorded for this Run."]),
          ...(result.nextBefore === null ? [] : [`Next page: --before ${result.nextBefore}`]),
          "History records capture time; recover-bundle checks the existing copy before evaluation.",
        ].join("\n"),
      );
    });
  warm
    .command("recover-bundle")
    .description("verify an existing candidate receipt and bundle without copying or rerunning")
    .argument("<run>")
    .argument("<request-id>")
    .requiredOption("--out <directory>", "existing canonical export directory on the daemon host")
    .option("--event-seq <sequence>", "require the receipt to match this capture event", num)
    .option("--json", "print JSON")
    .action(
      async (
        id: string,
        requestId: string,
        o: { out: string; eventSeq?: number; json?: boolean },
      ) => {
        const result = await (await client()).recoverWarmBundle(id, requestId, {
          out: o.out,
          eventSeq: o.eventSeq,
        });
        print(
          o.json,
          result,
          () =>
            `${result.receipt.directory}\nBundle SHA-256: ${result.receipt.bundleDigest}\nChecked at ${result.checkedAt}. ${result.eventSeq === null ? "On-disk receipt only; no structured capture event matched." : `Matches capture event #${result.eventSeq}.`}\nDevelopment capture only; independent evaluation and admission digest checks are still required.`,
        );
      },
    );
  warm
    .command("close")
    .argument("<run>")
    .option("--json", "print JSON")
    .action(async (id: string, o: { json?: boolean }) => {
      const run = await (await client()).closeWarm(id);
      print(o.json, run, () => summary(run));
    });
  warm
    .command("cancel-step")
    .argument("<run>")
    .argument("<request-id>")
    .option("--json", "print JSON")
    .action(async (id: string, requestId: string, o: { json?: boolean }) => {
      const run = await (await client()).cancelWarmStep(id, requestId);
      print(o.json, run, () => summary(run));
    });
}
