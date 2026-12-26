import {
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { cp, readdir } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import {
  dataDirectoryIssue,
  type OrbitPaths,
  physicalPath,
  stateDirectoryIssue,
} from "../config/paths.ts";
import { type FolderExportResult, inFolder, isTerminal, type Run } from "../contracts/index.ts";
import { StorageUnavailable, UserError } from "../lib/errors.ts";
import { nowIso } from "../lib/ids.ts";
import { pinInput } from "../lib/input-pins.ts";
import { directoryIdentity, discardStaging, holdDirectory } from "../lib/safe-fs.ts";
import { dirBytes } from "../records/index.ts";
import type { RunService } from "../runs/service.ts";
import type { Store } from "../store/index.ts";
import { retainedSolveDigest } from "./portable.ts";

interface ExportDeps {
  paths: OrbitPaths;
  runs: RunService;
  store: Store;
}

/** Recheck the physical destination before publishing or removing anything after a copy. */
function guard(directory: string) {
  const original = directoryIdentity(directory);
  if (!original) throw new UserError(`missing directory: ${directory}`);
  return () => {
    if (directoryIdentity(directory) !== original)
      throw new UserError(`directory changed during export: ${directory}`);
  };
}

function writeRecord(path: string, value: unknown) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 });
}

async function copyRun(runs: RunService, run: Run, parent: string, checkParent: () => void) {
  if (!isTerminal(run.state) || run.cleanup !== "done")
    throw new UserError("wait for execution and cleanup to finish before exporting Run files");
  const digest = retainedSolveDigest(run);
  if (run.remote && !digest) throw new UserError(`outputs stay on ${run.node}`);
  const scope = digest ? "output" : "root";
  const dirs = runs.recordDirs(run.id, scope);
  const checkSource = guard(dirs.root);
  if (digest) {
    const current = await pinInput(dirs.output, undefined, { rejectHardLinks: true });
    if (current.digest !== digest) throw new Error("retained solve output changed");
  }

  checkParent();
  const to = join(parent, run.id);
  using handles = new DisposableStack();
  const stage = mkdtempSync(join(parent, ".copy-"));
  const checkStage = holdDirectory(handles, stage);
  let published = false;
  try {
    // The daemon owns the generated record. A Run may already have a link with that name.
    writeRecord(join(stage, "run.json"), run);
    for (const name of await readdir(dirs.root)) {
      if (name === "run.json") continue;
      await cp(join(dirs.root, name), join(stage, name), {
        recursive: true,
        verbatimSymlinks: true,
        force: false,
        errorOnExist: true,
        mode: constants.COPYFILE_FICLONE,
      });
    }
    if (digest) {
      const output = join(stage, relative(dirs.root, dirs.output));
      const copied = await pinInput(output, undefined, { rejectHardLinks: true });
      if (copied.digest !== digest) throw new Error("retained solve output changed during export");
    }
    const bytes = await dirBytes(stage);
    runs.recordDirs(run.id, scope);
    checkSource();
    checkParent();
    checkStage();
    if (lstatSync(to, { throwIfNoEntry: false })) throw new UserError("destination already exists");
    renameSync(stage, to);
    published = true;
    return bytes ?? 0;
  } finally {
    if (!published) {
      await discardStaging(stage, () => {
        checkParent();
        return checkStage();
      });
    }
  }
}

/** Publish one complete Run at a time. The index includes skipped Runs and the reason for each. */
export async function exportFolder(
  { paths, runs, store }: ExportDeps,
  folder: string,
  dest: string,
): Promise<FolderExportResult> {
  const checkStorage = () => {
    const issue = stateDirectoryIssue(paths) ?? dataDirectoryIssue(paths);
    if (issue) throw new StorageUnavailable(issue);
  };
  checkStorage();
  const target = physicalPath(resolve(dest));
  for (const root of [paths.home, paths.data]) {
    const actual = physicalPath(root);
    if (target === actual || target.startsWith(actual + sep))
      throw new UserError("export outside Orbit's home and data directories");
  }
  if (existsSync(target) && readdirSync(target).length > 0)
    throw new UserError(`${dest} is not empty`);
  const members = store.folderMembers(folder);
  if (folder && !members.runs.length && !members.jobs.length)
    throw new UserError(`folder ${folder} is empty or does not exist`);
  mkdirSync(target, { recursive: true, mode: 0o700 });
  const checkTarget = guard(target);
  const runRoot = join(target, "runs");
  const jobRoot = join(target, "jobs");
  for (const root of [runRoot, jobRoot]) mkdirSync(root, { mode: 0o700 });
  const checkRuns = guard(runRoot);
  const checkJobs = guard(jobRoot);
  const skipped: string[] = [];
  const runIndex = [];
  const jobIndex = [];
  let bytes = 0;
  let copied = 0;
  // Recheck scope live, but keep the original folder if a Job moves between copies.
  for (const { id, createdAt, folder: originalFolder } of members.runs) {
    const run = runs.get(id);
    if (!run || run.id !== id || run.createdAt !== createdAt || !inFolder(run.folder, folder)) {
      skipped.push(`${id}: Run moved or removed during export`);
      continue;
    }
    runIndex.push({ id, name: run.spec.name ?? null, folder: originalFolder, state: run.state });
    try {
      bytes += await copyRun(runs, { ...run, folder: originalFolder }, runRoot, checkRuns);
      copied++;
    } catch (error) {
      checkStorage();
      checkRuns();
      skipped.push(`${id}: ${(error as Error).message}`);
    }
  }
  checkStorage();
  for (const { id, createdAt, folder: originalFolder } of members.jobs) {
    const job = store.getJob(id);
    if (!job || job.id !== id || job.createdAt !== createdAt || !inFolder(job.folder, folder)) {
      skipped.push(`${id}: Job moved or removed during export`);
      continue;
    }
    if (!id || id === "." || id === ".." || id.includes(sep))
      throw new UserError("invalid Job ID in folder");
    checkJobs();
    writeRecord(join(jobRoot, `${id}.json`), {
      job: { ...job, folder: originalFolder },
      trials: store.trials(id),
    });
    jobIndex.push({ id, name: job.spec.name ?? null, folder: originalFolder });
  }
  checkTarget();
  checkJobs();
  checkRuns();
  writeRecord(join(target, "index.json"), {
    folder,
    exportedAt: nowIso(),
    runs: runIndex,
    jobs: jobIndex,
    skipped,
  });
  return { dest, runs: copied, jobs: jobIndex.length, bytes, skipped };
}
