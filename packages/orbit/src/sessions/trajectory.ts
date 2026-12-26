import { createHash } from "node:crypto";
import {
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { AtifSource, AtifTrajectory, type Run, TRAJECTORY_MEDIA_PATH } from "../contracts/index.ts";
import { contentDigest } from "../lib/content-digest.ts";
import { stagedDirectories } from "../lib/creation.ts";
import { directoryIdentity, holdDirectory } from "../lib/safe-fs.ts";
import type { TrajectoryConversion } from "./atif.ts";
import { type ClaudeSubagentInput, convertClaudeTrajectory } from "./claude.ts";
import { convertCodexTrajectory } from "./codex.ts";
import { findRunSession, MAX_SESSION_BYTES, readSessionInput } from "./files.ts";
import { importAtif } from "./import.ts";
import { nativeStatus } from "./status.ts";

export async function convertSessionFile(
  file: string,
  harness: "codex" | "claude-code",
  root = dirname(file),
  existingInput?: string,
): Promise<TrajectoryConversion | null> {
  const input = existingInput ?? (await readSessionInput(file, root));
  if (!input.trim()) return null;
  const sourcePath = relative(root, file);
  const options = {
    sourcePath,
    sessionId:
      harness === "claude-code"
        ? file
            .split("/")
            .pop()
            ?.replace(/\.jsonl$/, "")
        : undefined,
  };
  try {
    if (harness === "codex") return convertCodexTrajectory(input, options);
    const children: ClaudeSubagentInput[] = [];
    const subdir = join(file.slice(0, -6), "subagents");
    const entries = await readdir(subdir, { withFileTypes: true }).catch(() => []);
    let bytes = Buffer.byteLength(input);
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const childFile = join(subdir, entry.name);
      const child = await readSessionInput(childFile, root, MAX_SESSION_BYTES - bytes);
      bytes += Buffer.byteLength(child);
      const agentId = entry.name.replace(/^agent-/, "").replace(/\.jsonl$/, "");
      let toolUseId: string | undefined;
      try {
        const meta = JSON.parse(
          await readSessionInput(childFile.replace(/\.jsonl$/, ".meta.json"), root, 1024 * 1024),
        );
        if (typeof meta.toolUseId === "string") toolUseId = meta.toolUseId;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      children.push({ input: child, agentId, toolUseId, sourcePath: relative(root, childFile) });
    }
    return convertClaudeTrajectory(input, { ...options, subagents: children });
  } catch (error) {
    if (
      error instanceof Error &&
      /contains no (trajectory|convertible conversation) steps/.test(error.message)
    )
      return null;
    throw error;
  }
}

export async function readAgentEvidence(agentDir: string, reader?: Run["transcript"]) {
  const source = await findRunSession(agentDir, reader);
  if (!source) return null;
  const input = await readSessionInput(source.file, agentDir);
  return { ...source, input, status: nativeStatus(input, source.harness) };
}

export async function loadAgentTrajectory(agentDir: string, reader?: Run["transcript"]) {
  if (reader?.source?.format === "atif") {
    const home = resolve(agentDir, reader.home);
    const root = await realpath(agentDir);
    const real = await realpath(home);
    if (real !== resolve(root, reader.home) || !real.startsWith(root + sep))
      throw new Error("unsafe ATIF Agent home");
    const result = await loadAtifTrajectory(home, { format: "atif", path: reader.source.glob });
    const orbit = result.trajectory.extra?.orbit;
    if (orbit) orbit.metadata = { ...orbit.metadata, source_root: "agent", home: reader.home };
    return result;
  }
  const source = await readAgentEvidence(agentDir, reader);
  if (!source) return null;
  const result = await convertSessionFile(source.file, source.harness, agentDir, source.input);
  if (!result) return null;
  const orbit = result.trajectory.extra?.orbit;
  if (orbit) orbit.metadata = { ...orbit.metadata, model_status: source.status };
  return { ...result, file: source.file };
}

export async function loadAtifTrajectory(output: string, source: AtifSource) {
  for (const directory of [dirname(output), output]) {
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error("unsafe ATIF output directory");
  }
  const checked = AtifSource.parse(source);
  const file = join(output, checked.path);
  const input = await readSessionInput(file, output);
  const result = importAtif(input, checked);
  const paths = new Map<string, string>();
  const assets = new Map<string, TrajectoryConversion["media"][number]>();
  let bytes = Buffer.byteLength(input);
  for (const asset of result.media) {
    let data: Buffer;
    const limit = Math.min(32 * 1024 * 1024, MAX_SESSION_BYTES - bytes);
    if (asset.base64 !== undefined) {
      data = Buffer.from(asset.base64, "base64");
      if (data.length > limit) throw new Error("ATIF media exceeds import limit");
    } else {
      if (/^[a-z][a-z0-9+.-]*:/i.test(asset.sourcePath))
        throw new Error("remote ATIF media must be collected locally before import");
      const sourceFile = asset.sourcePath.startsWith("/orbit/output/")
        ? join(output, asset.sourcePath.slice("/orbit/output/".length))
        : resolve(dirname(file), asset.sourcePath);
      data = Buffer.from(await readSessionInput(sourceFile, output, limit, "base64"), "base64");
    }
    bytes += data.length;
    const path = mediaPath(data, asset.path);
    paths.set(asset.path, path);
    assets.set(path, { path, mediaType: asset.mediaType, base64: data.toString("base64") });
  }
  remapMedia(result.trajectory, paths);
  return { ...result, media: [...assets.values()], file, mediaRoot: output };
}

function mediaPath(data: Buffer, path: string) {
  return `media/${createHash("sha256").update(data).digest("hex")}${extname(path)}`;
}

function remapMedia(trajectory: AtifTrajectory, paths: Map<string, string>) {
  if (!paths.size) return;
  const visit = (t: AtifTrajectory) => {
    const content = (parts: AtifTrajectory["steps"][number]["message"]) => {
      if (typeof parts !== "string")
        for (const part of parts)
          if (part.type !== "text")
            part.source.path = paths.get(part.source.path) ?? part.source.path;
    };
    for (const step of t.steps) {
      content(step.message);
      for (const item of step.observation?.results ?? [])
        if (item.content != null) content(item.content);
    }
    for (const child of t.subagent_trajectories ?? []) visit(child);
  };
  visit(trajectory);
}

export async function readTrajectory(dir: string): Promise<AtifTrajectory | null> {
  try {
    return AtifTrajectory.parse(
      JSON.parse(await readSessionInput(join(dir, "trajectory.json"), dirname(dirname(dir)))),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Content digest of a saved trajectory (independent of file formatting and transport). */
export const trajectoryDigest = (trajectory: AtifTrajectory): string => contentDigest(trajectory);

/** Where a replaced trajectory with this digest is retained, relative to the trajectory directory. */
export function versionPath(digest: string): string {
  const hex = /^sha256:([a-f0-9]{64})$/.exec(digest)?.[1];
  if (!hex) throw new Error("invalid trajectory digest");
  return `versions/${hex}.json`;
}

/**
 * The saved trajectory with this digest: its retained version, else the current document if it is
 * still that version. Null when neither has those contents; never a different version.
 */
export async function readTrajectoryVersion(
  dir: string,
  digest: string,
): Promise<AtifTrajectory | null> {
  for (const rel of [versionPath(digest), "trajectory.json"]) {
    let trajectory: AtifTrajectory;
    try {
      trajectory = AtifTrajectory.parse(
        JSON.parse(await readSessionInput(join(dir, rel), dirname(dirname(dir)))),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (trajectoryDigest(trajectory) === digest) return trajectory;
  }
  return null;
}

export function trajectorySummary(trajectory: AtifTrajectory): NonNullable<Run["trajectory"]> {
  const orbit = trajectory.extra?.orbit;
  if (!orbit) throw new Error("trajectory is missing Orbit provenance");
  return {
    ...(orbit.metadata?.source_root !== "agent" &&
    AtifSource.safeParse(orbit.metadata?.source).success
      ? { source: AtifSource.parse(orbit.metadata?.source) }
      : {}),
    schema: trajectory.schema_version,
    steps: trajectory.steps.length,
    completeness: orbit.completeness,
    importer: orbit.importer,
    digest: trajectoryDigest(trajectory),
  };
}

/** Only called after execution has stopped. Refuse pre-existing Agent-controlled links. */
function privateDirectory(base: string, path: string) {
  const rel = relative(base, path);
  if (rel.startsWith("..") || resolve(base, rel) !== path)
    throw new Error("unsafe trajectory directory");
  let parent = base;
  for (const part of rel.split(sep).filter(Boolean)) {
    parent = join(parent, part);
    if (!existsSync(parent)) mkdirSync(parent, { mode: 0o700 });
    const st = lstatSync(parent);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("unsafe trajectory directory");
  }
}

/** Rebuilds must preserve old evidence. Verify a previous or concurrent publication in bounded reads. */
async function verifyMedia(target: string, size: number) {
  await using file = await open(
    target,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  const st = await file.stat({ bigint: true });
  if (!st.isFile() || st.nlink !== 1n || Number(st.uid) !== process.getuid?.())
    throw new Error("unsafe trajectory media file");
  const mismatch = "trajectory media differs from its source; existing file retained";
  if (st.size !== BigInt(size)) throw new Error(mismatch);
  const hash = createHash("sha256");
  const block = Buffer.allocUnsafe(Math.min(size, 1024 * 1024));
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await file.read(block);
    if (!bytesRead) throw new Error(mismatch);
    hash.update(block.subarray(0, bytesRead));
    offset += bytesRead;
  }
  if (hash.digest("hex") !== basename(target, extname(target))) throw new Error(mismatch);
  const current = lstatSync(target, { bigint: true });
  if (current.dev !== st.dev || current.ino !== st.ino || current.ctimeNs !== st.ctimeNs)
    throw new Error("trajectory media changed during verification");
}

function publishMedia(candidate: string, target: string) {
  try {
    linkSync(candidate, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EOPNOTSUPP" && code !== "EPERM" && code !== "ENOSYS") throw error;
    copyFileSync(candidate, target, constants.COPYFILE_EXCL);
  }
  unlinkSync(candidate);
}

export async function saveTrajectory(
  root: string,
  result: TrajectoryConversion & { file: string; mediaRoot?: string },
  previous: AtifTrajectory | null,
  redact: (text: string) => string,
): Promise<AtifTrajectory> {
  const orbit = join(root, "orbit");
  const agent = join(orbit, "agent");
  const mediaRoot = result.mediaRoot ?? agent;
  const dir = join(orbit, "trajectory");
  const media = join(dir, "media");
  privateDirectory(root, dir);
  if (result.media.length || lstatSync(media, { throwIfNoEntry: false }))
    privateDirectory(root, media);
  using scope = new DisposableStack();
  const checkDir = holdDirectory(scope, dir);
  const checkMedia = result.media.length ? holdDirectory(scope, media) : undefined;
  const temp = mkdtempSync(join(dir, ".write-"));
  const original = stagedDirectories(scope).reserve(temp);
  const check = () => {
    checkDir();
    checkMedia?.();
    if (directoryIdentity(temp) !== original)
      throw new Error("trajectory staging directory changed");
  };
  const paths = new Map<string, string>();
  const pending = new Map<string, number>();
  for (const asset of result.media) {
    if (!TRAJECTORY_MEDIA_PATH.test(asset.path)) throw new Error("unsafe trajectory media path");
    let path = asset.path;
    let data: Buffer;
    if (asset.base64 !== undefined) data = Buffer.from(asset.base64, "base64");
    else {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(asset.sourcePath))
        throw new Error("remote media is not downloaded during trajectory generation");
      const source = asset.sourcePath.startsWith("/orbit/agent/")
        ? join(agent, asset.sourcePath.slice("/orbit/agent/".length))
        : result.mediaRoot && asset.sourcePath.startsWith("/orbit/output/")
          ? join(mediaRoot, asset.sourcePath.slice("/orbit/output/".length))
          : resolve(dirname(result.file), asset.sourcePath);
      const actual = await realpath(source);
      if (!actual.startsWith((await realpath(mediaRoot)) + sep))
        throw new Error("trajectory media leaves its source root");
      // The bounded descriptor reader also supports binary content via a lossless base64 encoding.
      data = Buffer.from(
        await readSessionInput(source, mediaRoot, 32 * 1024 * 1024, "base64"),
        "base64",
      );
      // Native session references initially identify a source path, whose bytes can change.
      path = mediaPath(data, asset.path);
      paths.set(asset.path, path);
    }
    if (pending.has(path)) continue;
    check();
    const target = join(dir, path);
    const existing = lstatSync(target, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) throw new Error("unsafe trajectory media file");
    if (existing) await verifyMedia(target, data.length);
    else {
      writeFileSync(join(temp, basename(path)), data, { mode: 0o600, flag: "wx" });
      pending.set(path, data.length);
    }
  }
  const trajectory = redactTrajectory(result.trajectory, redact);
  remapMedia(trajectory, paths);
  const current = join(dir, "trajectory.json");
  const file = join(temp, "trajectory.json");
  check();
  writeFileSync(file, `${JSON.stringify(trajectory, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  // Stage every write before exposing media. A concurrent winner must match the same bytes.
  check();
  for (const [path, size] of pending) {
    const target = join(dir, path);
    try {
      publishMedia(join(temp, basename(path)), target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await verifyMedia(target, size);
      check();
    }
  }
  // A report revision may have pinned the replaced document: keep its bytes under its digest. The
  // link only lasts until the rename below, so no file stays shared.
  if (previous && existsSync(current)) {
    const digest = trajectoryDigest(previous);
    if (digest !== trajectoryDigest(trajectory)) {
      privateDirectory(root, join(dir, "versions"));
      const kept = join(dir, versionPath(digest));
      if (!existsSync(kept)) linkSync(current, kept);
    }
  }
  renameSync(file, current);
  return trajectory;
}

export function redactTrajectory(
  value: AtifTrajectory,
  redact: (text: string) => string,
): AtifTrajectory {
  const clean = (v: unknown): unknown =>
    typeof v === "string"
      ? redact(v)
      : Array.isArray(v)
        ? v.map(clean)
        : v && typeof v === "object"
          ? Object.fromEntries(Object.entries(v).map(([k, item]) => [k, clean(item)]))
          : v;
  return AtifTrajectory.parse(clean(value));
}
