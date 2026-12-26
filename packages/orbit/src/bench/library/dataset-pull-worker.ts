// `orbit __pull <plan>`: the body of a dataset pull Run. It only downloads and checks; the daemon
// registers the dataset after the Run succeeded and its cleanup is confirmed.
import { lstatSync, readdirSync, readFileSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { DatasetVersion, type PulledResource } from "../../contracts/index.ts";
import { fileSha256 } from "../../lib/content-digest.ts";
import { downloadRef, downloadSize } from "../../lib/download-format.ts";
import { StorageUnavailable, UserError } from "../../lib/errors.ts";
import { exec } from "../../lib/exec.ts";
import { checkDestination, DestinationGuard } from "./download-path.ts";
import { acquireResource } from "./preparation-worker.ts";

export const PullPlan = z.object({
  ref: z.string(),
  id: z.string(),
  name: z.string(),
  catalog: z.boolean(),
  version: DatasetVersion,
  directory: z.string(),
  destinationGuard: DestinationGuard.optional(),
  reuseFile: z.object({ stamp: z.string(), sha256: z.string().optional() }).optional(),
  paths: z.record(z.string(), z.string()),
  hfEndpoint: z.string(),
  harborPython: z.string().optional(),
  tokenEnv: z.string().optional(),
});
export type PullPlan = z.infer<typeof PullPlan>;

export const PullResult = z.object({
  destinationGuard: DestinationGuard.optional(),
  resources: z.record(
    z.string(),
    z.object({
      path: z.string(),
      resolved: z.string().optional(),
      stamp: z.string().optional(),
      sha256: z.string().optional(),
    }),
  ),
  files: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
});
export type PullResult = z.infer<typeof PullResult>;

export function downloadFileStamp(path: string) {
  const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!st) return;
  if (!st.isFile()) throw new UserError(`${path}: expected a regular dataset file`);
  return [st.dev, st.ino, st.birthtimeNs, st.size, st.mtimeNs].join(":");
}

export function checkDownloadedFile(path: string, expected: string | undefined) {
  if (downloadFileStamp(path) !== expected)
    throw new StorageUnavailable(`${path}: dataset file changed. Restore the file and retry.`);
}

function usage(path: string): { files: number; bytes: number } {
  const st = statSync(path);
  if (!st.isDirectory()) return { files: 1, bytes: st.size };
  let files = 0;
  let bytes = 0;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.isSymbolicLink()) continue;
    const sub = usage(join(path, entry.name));
    files += sub.files;
    bytes += sub.bytes;
  }
  return { files, bytes };
}

export async function pullDataset(plan: PullPlan): Promise<PullResult> {
  const token = plan.tokenEnv ? process.env[plan.tokenEnv] : undefined;
  if (token && /[\r\n]/.test(token)) throw new Error("Download token contains a line break");
  const result: PullResult = { resources: {}, files: 0, bytes: 0 };
  let guard = plan.destinationGuard;
  for (const resource of plan.version.resources) {
    checkDestination(plan.directory, guard);
    const path = plan.paths[resource.id] as string;
    const existing = resource.kind === "file" ? downloadFileStamp(path) : undefined;
    if (resource.kind === "file" && !resource.sha256 && existing !== plan.reuseFile?.stamp)
      throw new StorageUnavailable(`${path}: dataset file changed while queued. Retry the pull.`);
    // An empty directory the user created in advance counts as absent.
    let publishing = guard?.target === null;
    try {
      if (
        resource.kind !== "file" &&
        statSync(path).isDirectory() &&
        readdirSync(path).length === 0
      ) {
        rmdirSync(path);
        if (path === plan.directory) publishing = true;
      }
    } catch {}
    let resolved: string | undefined;
    await acquireResource(resource, path, resource.access === "authorization" ? token : undefined, {
      hfEndpoint: plan.hfEndpoint,
      harborPython: plan.harborPython,
      onResolved: (r) => (resolved = r),
    });
    if (resource.kind === "git") {
      const head = await exec("git", ["-C", path, "rev-parse", "HEAD"]);
      if (head.code === 0) resolved = head.stdout.trim();
    }
    guard = checkDestination(plan.directory, guard, publishing);
    const entry: PullResult["resources"][string] = { path, ...(resolved ? { resolved } : {}) };
    if (resource.kind === "file") {
      if (existing) checkDownloadedFile(path, existing);
      const stamp = downloadFileStamp(path);
      if (!stamp) throw new StorageUnavailable(`${path}: dataset file missing after download`);
      entry.stamp = stamp;
      if (!resource.sha256) {
        entry.sha256 = await fileSha256(path);
        checkDownloadedFile(path, plan.reuseFile?.stamp ?? stamp);
        if (plan.reuseFile?.sha256 && entry.sha256 !== plan.reuseFile.sha256)
          throw new UserError(`${path}: existing file no longer matches its recorded SHA-256`);
      }
    }
    const counted = usage(path);
    result.files += counted.files;
    result.bytes += counted.bytes;
    result.resources[resource.id] = entry;
  }
  if (guard) result.destinationGuard = guard;
  return result;
}

export function pulledResources(
  plan: PullPlan,
  result: PullResult,
): Record<string, PulledResource> {
  return Object.fromEntries(
    plan.version.resources.map((r) => [
      r.id,
      {
        kind: r.kind,
        url: r.url,
        ...(r.revision ? { revision: r.revision } : {}),
        ...(result.resources[r.id]?.resolved ? { resolved: result.resources[r.id]?.resolved } : {}),
        sha256: r.sha256 ?? result.resources[r.id]?.sha256,
        ...(r.includes ? { includes: r.includes } : {}),
        path: result.resources[r.id]?.path ?? (plan.paths[r.id] as string),
      },
    ]),
  );
}

export async function pullMain(file: string): Promise<void> {
  const output = process.env.ORBIT_OUTPUT;
  try {
    if (!output) throw new Error("Dataset pulls must run through the Orbit daemon.");
    const plan = PullPlan.parse(JSON.parse(readFileSync(file, "utf8")));
    console.log(
      `Pulling ${downloadRef({ ref: plan.ref, catalog: plan.catalog, ...plan.version })} into ${plan.directory}`,
    );
    const result = await pullDataset(plan);
    writeFileSync(join(output, "pull.json"), `${JSON.stringify(result, null, 2)}\n`, {
      mode: 0o600,
    });
    console.log(
      `Files ready: ${result.files} (${downloadSize(result.bytes)}). Waiting for cleanup before registering ${plan.name}.`,
    );
  } catch (e) {
    console.error(`Pull failed: ${(e as Error).message}`);
    if (output)
      writeFileSync(
        join(output, "pull-error.json"),
        JSON.stringify({ message: (e as Error).message }),
        { mode: 0o600 },
      );
    process.exitCode = 1;
  }
}
