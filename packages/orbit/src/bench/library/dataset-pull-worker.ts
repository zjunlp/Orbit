// `orbit __pull <plan>`: the body of a dataset pull Run. It only downloads and checks; the daemon
// registers the dataset after the Run succeeded and its cleanup is confirmed.
import { readdirSync, readFileSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { DatasetVersion, type PulledResource } from "../../contracts/index.ts";
import { exec } from "../../lib/exec.ts";
import { acquireResource } from "./preparation-worker.ts";

export const PullPlan = z.object({
  ref: z.string(),
  id: z.string(),
  name: z.string(),
  catalog: z.boolean(),
  version: DatasetVersion,
  directory: z.string(),
  paths: z.record(z.string(), z.string()),
  hfEndpoint: z.string(),
  harborPython: z.string().optional(),
  tokenEnv: z.string().optional(),
});
export type PullPlan = z.infer<typeof PullPlan>;

export const PullResult = z.object({
  resources: z.record(z.string(), z.object({ path: z.string(), resolved: z.string().optional() })),
  files: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
});
export type PullResult = z.infer<typeof PullResult>;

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
  for (const resource of plan.version.resources) {
    const path = plan.paths[resource.id] as string;
    // An empty directory the user created in advance counts as absent.
    try {
      if (statSync(path).isDirectory() && readdirSync(path).length === 0) rmdirSync(path);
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
    const counted = usage(path);
    result.files += counted.files;
    result.bytes += counted.bytes;
    result.resources[resource.id] = { path, ...(resolved ? { resolved } : {}) };
  }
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
        ...(r.sha256 ? { sha256: r.sha256 } : {}),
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
    console.log(`Pulling ${plan.ref}@${plan.version.version} into ${plan.directory}`);
    const result = await pullDataset(plan);
    writeFileSync(join(output, "pull.json"), `${JSON.stringify(result, null, 2)}\n`, {
      mode: 0o600,
    });
    console.log(
      `Pulled ${result.files} file(s), ${(result.bytes / 1e6).toFixed(1)} MB; the daemon registers dataset ${plan.name}.`,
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
