import { isUtf8 } from "node:buffer";
import { execFile, spawn } from "node:child_process";
import { constants, lstatSync, readlinkSync, realpathSync } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readlink,
  realpath,
  symlink,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { OrbitPaths } from "../config/paths.ts";
import type { CodeSnapshot, Run } from "../contracts/index.ts";
import { exec } from "../lib/exec.ts";
import { discardStaging, holdDirectory } from "../lib/safe-fs.ts";

export const MAX_SNAPSHOT_BYTES = 2 * 1024 ** 3;
const COPY_BATCH = 16;
const MAX_DIFF_BYTES = 256 * 1024 ** 2;
const execute = promisify(execFile);

async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv) {
  const r = await exec("git", ["-C", cwd, ...args], { timeoutMs: 120_000, env });
  return r;
}

async function gitOut(cwd: string, args: string[]): Promise<string | null> {
  const r = await git(cwd, args);
  return r.code === 0 ? r.stdout.replace(/\n$/, "") : null;
}

/** A replacement character can silently select another file when paths are decoded to strings. */
function pathText(bytes: Buffer) {
  if (!isUtf8(bytes))
    throw new Error("Snapshot paths must use UTF-8. Rename files with invalid UTF-8 names.");
  return bytes.toString();
}

async function gitPaths(cwd: string, args: string[], env?: NodeJS.ProcessEnv) {
  const { stdout } = await execute("git", ["-C", cwd, ...args], {
    encoding: "buffer",
    env,
    timeout: 120_000,
    maxBuffer: 256 * 1024 ** 2,
  }).catch((error: Error & { stderr?: Buffer }) => {
    const command = args[0] === "ls-files" ? "git ls-files" : "git diff (temp index)";
    throw new Error(`${command} failed: ${error.stderr?.toString().trim() || error.message}`);
  });
  return pathText(stdout).split("\0").filter(Boolean);
}

/**
 * Which version of a directory's repository is checked out: commit, the tag `git describe` gives,
 * and whether tracked files changed. Null outside a git repository.
 */
export async function gitSource(
  dir: string,
): Promise<{ commit: string; describe: string | null; dirty: boolean } | null> {
  const commit = await gitOut(dir, ["rev-parse", "--verify", "-q", "HEAD"]);
  if (!commit) return null;
  // describe --dirty may rewrite the index even with optional locks disabled.
  const tag = await gitOut(dir, ["describe", "--tags", "--always", commit]);
  const status = ["--no-optional-locks", "status", "--porcelain", "--untracked-files=no"];
  const changes = await gitOut(dir, status);
  const dirty = Boolean(changes && (await gitOut(dir, [...status, "--", "."])));
  return { commit, describe: tag && changes ? `${tag}-dirty` : tag, dirty };
}

type Storage = Pick<OrbitPaths, "home" | "data">;

function inside(root: string, file: string): string | null {
  const path = relative(root, file);
  return !path || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path) ? null : path;
}

/** A linked project or build directory can hide a checkout between two external paths. */
async function throughRepository(root: string, file: string) {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    const parent = pathText(await realpath(dir, { encoding: "buffer" }));
    if (parent === root || inside(root, parent)) return true;
    if (dirname(dir) === dir) return false;
  }
}

function checkedRecipe(workspace: string, path: string): string {
  const file = join(workspace, path);
  if (
    inside(workspace, file) !== path ||
    !lstatSync(workspace, { throwIfNoEntry: false })?.isDirectory() ||
    !lstatSync(file, { throwIfNoEntry: false })?.isFile() ||
    realpathSync(file) !== join(realpathSync(workspace), path)
  )
    throw new Error(`snapshot Dockerfile is missing or changed: ${path}`);
  return path;
}

// A project called app might be a link to repo/app in an unrelated build directory.
function repositoryAlias(project: string, repo: string, subdir: string): string | null {
  if (!subdir || !project.endsWith(sep + subdir)) return null;
  const parent = resolve(project.slice(0, -subdir.length));
  if (parent === repo) return null;
  try {
    return realpathSync(parent) === repo ? parent : null;
  } catch {
    // A direct link still records its target after the checkout moves.
    try {
      return resolve(dirname(parent), readlinkSync(parent)) === repo ? parent : null;
    } catch {
      return null;
    }
  }
}

/** The local launcher and the remote packer must select the same captured recipe. */
export function snapshotDockerfile(run: Pick<Run, "code" | "spec">, workspace: string) {
  const { code, spec } = run;
  if (!code || !spec.dockerfile || code.dockerfile === null) return null;
  if (code.dockerfile !== undefined) return checkedRecipe(workspace, code.dockerfile);

  // Older Runs saved a project alias and the real repository root separately.
  const { repo, subdir } = code;
  const project = spec.project && resolve(spec.project);
  const alias = project && repositoryAlias(project, repo, subdir);
  function recordedPath(file: string) {
    const child = project && inside(project, file);
    return inside(repo, file) ?? (child ? join(subdir, child) : alias && inside(alias, file));
  }
  let path = recordedPath(spec.dockerfile);
  if (!path) {
    // A separate directory alias may still identify this checkout.
    try {
      path = inside(repo, join(realpathSync(dirname(spec.dockerfile)), basename(spec.dockerfile)));
    } catch {
      return null;
    }
  }
  if (!path) return null;

  // Resolve captured links against the original repository coordinates, never its current files.
  for (let depth = 0; depth < 40; depth++) {
    if (inside(workspace, join(workspace, path)) !== path) break;
    const parts = path.split(sep);
    let file = workspace;
    const link = parts.findIndex((name) => {
      file = join(file, name);
      return lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink();
    });
    if (link < 0) return checkedRecipe(workspace, path);
    const target = resolve(
      repo,
      ...parts.slice(0, link),
      pathText(readlinkSync(file, { encoding: "buffer" })),
      ...parts.slice(link + 1),
    );
    path = recordedPath(target);
    if (!path) break;
  }
  throw new Error(`cannot resolve the recorded Dockerfile within the snapshot: ${spec.dockerfile}`);
}

/** Use Git's actual selection so an ignored local state directory is still supported. */
export async function inspectSnapshot(project: string, storage?: Storage, dockerfile?: string) {
  const abs = pathText(await realpath(project, { encoding: "buffer" }));
  const root = await gitOut(abs, ["rev-parse", "--show-toplevel"]);
  if (!root) throw new Error(`${abs} is not inside a git repository`);
  const subdir = relative(root, abs);
  if (subdir === ".." || subdir.startsWith(`..${sep}`))
    throw new Error(`${abs} is outside the Git working tree at ${root}`);
  const files = [...new Set(await gitPaths(root, ["ls-files", "-co", "--exclude-standard", "-z"]))];
  const staged = await gitPaths(root, ["ls-files", "--stage", "-z"]);
  const gitlinks = [];
  const submodules = new Set<string>();
  for (const item of staged) {
    if (!item.startsWith("160000 ")) continue;
    const separator = item.indexOf("\t");
    const path = item.slice(separator + 1);
    const [, hash, stage] = item.slice(0, separator).split(" ");
    if (stage !== "0") throw new Error(`Resolve the submodule conflict at ${path} before capture`);
    submodules.add(path);
    gitlinks.push(`160000,${hash},${path}`);
  }

  let recipe: string | null | undefined;
  if (dockerfile) {
    recipe = inside(root, pathText(await realpath(dockerfile, { encoding: "buffer" })));
    const excluded = recipe
      ? submodules.has(recipe) || !files.includes(recipe)
      : inside(root, dockerfile) ||
        inside(project, dockerfile) ||
        (await throughRepository(root, dockerfile));
    if (excluded)
      throw new Error(
        `Dockerfile is outside the Git snapshot: ${dockerfile}. Include it in Git, use a separate build directory or pass --no-snapshot.`,
      );
  }
  const commit = await gitOut(root, ["rev-parse", "--verify", "-q", "HEAD"]);
  if (storage) {
    for (const kind of ["home", "data"] as const) {
      const dir = relative(root, await realpath(storage[kind]));
      if (dir === ".." || dir.startsWith(`..${sep}`)) continue;
      let visible = !dir || files.some((file) => file === dir || file.startsWith(dir + sep));
      // A staged deletion can still put the original contents in the patch.
      if (!visible && commit) {
        const tree = await git(root, [
          "--literal-pathspecs",
          "ls-tree",
          "--name-only",
          "-z",
          commit,
          "--",
          dir,
        ]);
        if (tree.code !== 0) throw new Error(`git ls-tree failed: ${tree.stderr.trim()}`);
        visible = Boolean(tree.stdout);
      }
      if (!visible && kind === "data") {
        // Preflight runs before a submission creates its first log.
        const ignored = await git(root, [
          "check-ignore",
          "-q",
          "--",
          join(dir, "runs", "snapshot-check", "log.txt"),
        ]);
        if (ignored.code > 1) throw new Error(`git check-ignore failed: ${ignored.stderr.trim()}`);
        visible = ignored.code !== 0;
      }
      if (visible)
        throw new Error(
          `The snapshot includes ORBIT_${kind.toUpperCase()}. Keep Orbit storage outside the repository or exclude it from Git, including tracked files in HEAD and the index.`,
        );
    }
  }
  return { root, subdir, files, commit, recipe, gitlinks, submodules };
}

/** Preserve arbitrary patch bytes without buffering a second copy of the project in the daemon. */
async function writeDiff(file: string, args: string[], env: NodeJS.ProcessEnv) {
  await using patch = await open(file, "wx", 0o600);
  const child = spawn("git", args, {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
    killSignal: "SIGKILL",
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk.slice(0, 500 - stderr.length);
  });
  const finished = new Promise<string | null>((resolve) => {
    child.once("error", (error) => resolve(error.message));
    child.once("close", (code, signal) =>
      resolve(code === 0 ? null : stderr.trim() || signal || `git exited with ${code}`),
    );
  });
  let bytes = 0;
  try {
    for await (const chunk of child.stdout) {
      bytes += chunk.length;
      if (bytes > MAX_DIFF_BYTES) {
        child.kill();
        break;
      }
      await patch.writeFile(chunk);
    }
  } catch (error) {
    child.kill();
    await finished;
    throw error;
  }
  const failure = await finished;
  const reason = bytes > MAX_DIFF_BYTES ? `exceeds ${MAX_DIFF_BYTES / 1024 ** 2} MiB` : failure;
  if (reason) await patch.writeFile(`\n# orbit: diff incomplete: ${reason}\n`);
}

async function entry(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

/**
 * Copy the selected files and derive the diff from that copy. The user's repository,
 * index and refs are unchanged even when the source is edited during capture.
 */
export async function snapshotProject(
  project: string,
  dest: string,
  diffFile: string,
  storage?: Storage,
  dockerfile?: string,
): Promise<CodeSnapshot> {
  const { root, subdir, files, commit, recipe, gitlinks, submodules } = await inspectSnapshot(
    project,
    storage,
    dockerfile,
  );
  const branch = commit ? await gitOut(root, ["rev-parse", "--abbrev-ref", "HEAD"]) : null;
  let bytes = 0;
  let fileCount = 0;
  await mkdir(join(dest, subdir), { recursive: true });
  const prepared = new Map<string, Promise<boolean>>([[".", Promise.resolve(true)]]);
  function directory(path: string): Promise<boolean> {
    let ready = prepared.get(path);
    if (!ready) {
      ready = directory(dirname(path)).then(async (parent) => {
        // The index can still name children of a directory replaced by a file or a link.
        if (!parent || !(await entry(join(root, path)))?.isDirectory()) return false;
        await mkdir(join(dest, path), { recursive: true });
        return true;
      });
      prepared.set(path, ready);
    }
    return ready;
  }
  async function copy(f: string) {
    if (submodules.has(f) || !(await directory(dirname(f)))) return;
    const src = join(root, f);
    const st = await entry(src);
    if (!st) return;
    if (st.isDirectory()) {
      if (f.endsWith("/")) submodules.add(f.slice(0, -1));
      return;
    }
    const out = join(dest, f);
    if (st.isSymbolicLink()) {
      await symlink(await readlink(src, { encoding: "buffer" }), out);
    } else if (st.isFile()) {
      bytes += st.size;
      if (bytes > MAX_SNAPSHOT_BYTES) {
        throw new Error(
          `snapshot exceeds ${MAX_SNAPSHOT_BYTES / 1024 ** 3} GiB; gitignore data/weights and mount them instead`,
        );
      }
      await copyFile(src, out, constants.COPYFILE_FICLONE);
    } else return;
    fileCount++;
  }
  for (let i = 0; i < files.length; i += COPY_BATCH) {
    // Rollback can remove the staging directory as soon as we throw.
    const batch = await Promise.allSettled(files.slice(i, i + COPY_BATCH).map(copy));
    const failure = batch.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  }

  if (recipe) checkedRecipe(dest, recipe);

  // Both the index and newly written blobs stay outside the user's repository.
  const gitDir = await gitOut(root, ["rev-parse", "--absolute-git-dir"]);
  if (!gitDir) throw new Error("git directory not found");
  const realObjects = await gitOut(root, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "objects",
  ]);
  if (!realObjects) throw new Error("git object directory not found");
  // Keep temporary Git objects on the Run's disk, outside the captured workspace.
  const temp = await mkdtemp(join(dirname(resolve(dest)), ".orbit-snapshot-"));
  using scope = new DisposableStack();
  const checkTemp = holdDirectory(scope, temp);
  try {
    const tmpIndex = join(temp, "index");
    const objects = join(temp, "objects");
    await mkdir(objects);
    const alternates = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
    const env = {
      ...process.env,
      GIT_DIR: gitDir,
      GIT_WORK_TREE: resolve(dest),
      GIT_INDEX_FILE: tmpIndex,
      GIT_OBJECT_DIRECTORY: objects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: `${JSON.stringify(realObjects)}${alternates ? `:${alternates}` : ""}`,
    };
    // Build a full index of just the copied files, including tracked paths matched by .gitignore.
    // Importing the original index would also import skip-worktree and assume-unchanged flags.
    const config = [
      "-c",
      "core.filemode=true",
      "-c",
      "core.splitIndex=false",
      "-c",
      "core.sparseCheckout=false",
      "-c",
      "index.sparse=false",
    ];
    const add = await git(dest, [...config, "add", "-A", "--force", "--", "."], env);
    if (add.code !== 0) throw new Error(`git add (temp index) failed: ${add.stderr.trim()}`);
    // A gitlink records its staged commit even though the workspace omits the submodule.
    for (let i = 0; i < gitlinks.length; i += COPY_BATCH) {
      const flags = gitlinks.slice(i, i + COPY_BATCH).flatMap((link) => ["--cacheinfo", link]);
      const result = await git(dest, [...config, "update-index", "--add", ...flags], env);
      if (result.code !== 0) throw new Error(`git update-index failed: ${result.stderr.trim()}`);
    }
    const diff = [
      ...config,
      "diff",
      "--cached",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--src-prefix=a/",
      "--dst-prefix=b/",
    ];
    // Without a commit, --cached compares to the empty tree of this repository's object format.
    const base = commit ? [commit, "--"] : ["--"];
    const changedFiles = await gitPaths(dest, [...diff, "--name-only", "-z", ...base], env);
    await writeDiff(diffFile, ["-C", dest, ...diff, "--binary", ...base], env);
    return {
      repo: root,
      subdir,
      ...(recipe !== undefined && { dockerfile: recipe }),
      commit,
      branch,
      dirty: changedFiles.length > 0,
      changedFiles,
      skippedSubmodules: [...submodules].sort(),
      fileCount,
      bytes,
    };
  } finally {
    await discardStaging(temp, checkTemp);
  }
}
