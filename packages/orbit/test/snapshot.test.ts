import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { copyFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { formatRun } from "../src/cli/format.ts";
import { OrbitClient } from "../src/client/index.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import { CodeSnapshot } from "../src/contracts/index.ts";
import { type AppDeps, createApp } from "../src/daemon/app.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";
import { gitSource, inspectSnapshot, snapshotProject } from "../src/workspace/snapshot.ts";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, copyFile: vi.fn(fs.copyFile), mkdtemp: vi.fn(fs.mkdtemp) };
});

const homes: string[] = [];
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  homes.push(dir);
  return dir;
};
afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});
const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: "pipe" });

const indices = (dir: string) =>
  readdirSync(join(dir, ".git"))
    .filter((file) => file === "index" || file.startsWith("sharedindex."))
    .map((file) => [file, readFileSync(join(dir, ".git", file))]);

function repo(): string {
  const d = temp("orbit-repo-");
  const git = (...a: string[]) => execFileSync("git", ["-C", d, ...a], { stdio: "pipe" });
  git("init", "-q");
  mkdirSync(join(d, "src"));
  writeFileSync(join(d, "src/a.py"), "print(1)\n");
  writeFileSync(join(d, ".gitignore"), "data/\n");
  git("add", ".");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  return d;
}

describe("snapshotProject", () => {
  it("replays the copied executable bits when Git ignores local mode changes", async () => {
    const d = repo();
    const out = temp("orbit-snap-");
    const script = join(d, "run.sh");
    writeFileSync(script, "#!/bin/sh\n", { mode: 0o755 });
    git(d, "-c", "core.filemode=true", "add", "run.sh");
    git(d, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "executable");
    git(d, "config", "--local", "core.filemode", "false");
    const clean = await snapshotProject(d, join(out, "clean"), join(out, "clean.diff"));
    expect(clean.dirty).toBe(false);
    expect(readFileSync(join(out, "clean.diff"), "utf8")).toBe("");

    chmodSync(script, 0o644);
    writeFileSync(join(d, "new.sh"), "#!/bin/sh\n", { mode: 0o755 });
    const patch = join(out, "code.diff");
    const changed = await snapshotProject(d, join(out, "changed"), patch);
    expect(changed.changedFiles).toEqual(["new.sh", "run.sh"]);
    expect(git(d, "config", "core.filemode").trim()).toBe("false");
    git(d, "apply", "--cached", patch);
    expect(git(d, "ls-files", "--stage", "run.sh")).toMatch(/^100644 /);
    expect(git(d, "ls-files", "--stage", "new.sh")).toMatch(/^100755 /);
  });

  it("rejects a Dockerfile shadowed by a staged submodule during review as well as capture", async () => {
    const d = repo();
    const out = temp("orbit-snap-");
    const recipe = join(d, "Dockerfile");
    git(
      d,
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${git(d, "rev-parse", "HEAD").trim()},Dockerfile`,
    );
    writeFileSync(recipe, "FROM scratch\n");
    await expect(inspectSnapshot(d, undefined, recipe)).rejects.toThrow(/outside the Git snapshot/);
    await expect(
      snapshotProject(d, join(out, "ws"), join(out, "code.diff"), undefined, recipe),
    ).rejects.toThrow(/outside the Git snapshot/);
    expect(readdirSync(out)).toEqual([]);
  });

  it("describes the bytes actually copied even if the original changes before git add", async () => {
    const d = repo();
    const out = temp("orbit-snap-");
    const original = join(d, "src/a.py");
    const diff = join(out, "code.diff");
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    writeFileSync(original, "print(2)\n");
    vi.mocked(copyFile).mockImplementation(async (src, dest, flags) => {
      await fs.copyFile(src, dest, flags);
      if (src === original) {
        writeFileSync(original, "print(3)\n");
        writeFileSync(join(d, "late.txt"), "after copy\n");
      }
    });
    try {
      const snap = await snapshotProject(d, join(out, "ws"), diff);
      expect(readFileSync(join(out, "ws/src/a.py"), "utf8")).toBe("print(2)\n");
      expect(readFileSync(original, "utf8")).toBe("print(3)\n");
      expect(snap.changedFiles).toEqual(["src/a.py"]);
      expect(readFileSync(diff, "utf8")).toContain("+print(2)");
      expect(readFileSync(diff, "utf8")).not.toContain("+print(3)");
      expect(git(d, "diff", "--cached", "--name-only")).toBe("");
    } finally {
      vi.mocked(copyFile).mockReset();
    }
  });

  it.each(["checkout", "checkout "])("resolves a linked project inside %j", async (name) => {
    const out = temp("orbit-snap-");
    const d = join(out, name);
    renameSync(repo(), d);
    symlinkSync(join(d, "src"), join(out, "project"));
    const snap = await snapshotProject(join(out, "project"), join(out, "ws"), join(out, "diff"));
    expect(snap.repo).toBe(d);
    expect(snap.subdir).toBe("src");
    expect(readFileSync(join(out, "ws", snap.subdir, "a.py"), "utf8")).toBe("print(1)\n");
  });

  it("records a tracked file replaced by a directory without treating it as a submodule", async () => {
    const d = repo();
    const out = temp("orbit-snap-");
    rmSync(join(d, "src/a.py"));
    mkdirSync(join(d, "src/a.py"));
    writeFileSync(join(d, "src/a.py/file"), "nested\n");
    const snap = await snapshotProject(d, join(out, "ws"), join(out, "diff"));
    expect(snap.skippedSubmodules).toEqual([]);
    expect(snap.changedFiles).toEqual(["src/a.py", "src/a.py/file"]);
    expect(readFileSync(join(out, "ws/src/a.py/file"), "utf8")).toBe("nested\n");
  });

  it("keeps non-UTF-8 text changes byte-for-byte in a private Git patch", async () => {
    const d = repo();
    const out = temp("orbit-snap-");
    const diff = join(out, "diff");
    const bytes = Buffer.from("caf\xe9\n", "latin1");
    writeFileSync(join(d, "names.txt"), bytes);
    await snapshotProject(d, join(out, "ws"), diff);
    expect(readFileSync(diff).includes(bytes)).toBe(true);
    expect(statSync(diff).mode & 0o777).toBe(0o600);
    git(d, "apply", "--cached", "--check", diff);
    const replay = join(out, "replay");
    mkdirSync(replay);
    git(replay, "apply", diff);
    expect(readFileSync(join(replay, "names.txt"))).toEqual(bytes);
  });

  it("rejects undecodable filenames without aliasing real Unicode names", async () => {
    const d = repo();
    const out = temp("orbit-snap-");
    const invalid = Buffer.concat([Buffer.from(join(d, "bad-")), Buffer.of(0xff)]);
    writeFileSync(join(d, "bad-\ufffd"), "valid Unicode\n");
    writeFileSync(invalid, "a different file\n");
    await expect(snapshotProject(d, join(out, "ws"), join(out, "diff"))).rejects.toThrow(/UTF-8/);
    expect(existsSync(join(out, "ws"))).toBe(false);
    git(d, "add", ".");
    git(d, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "paths");
    rmSync(invalid);
    git(d, "add", "-A");
    await expect(snapshotProject(d, join(out, "ws"), join(out, "diff"))).rejects.toThrow(/UTF-8/);
    expect(existsSync(join(out, "diff"))).toBe(false);
  });

  it("preserves arbitrary link targets and valid filenames containing U+FFFD", async () => {
    const d = repo();
    const out = temp("orbit-snap-");
    const target = Buffer.of(0x61, 0xff);
    symlinkSync(target, join(d, "link-\ufffd"));
    const snap = await snapshotProject(d, join(out, "ws"), join(out, "diff"));
    expect(snap.changedFiles).toEqual(["link-\ufffd"]);
    expect(readlinkSync(join(out, "ws/link-\ufffd"), { encoding: "buffer" })).toEqual(target);
    git(d, "apply", "--cached", "--check", join(out, "diff"));
  });

  it("uses replayable Git prefixes independent of local display preferences", async () => {
    const d = repo();
    const out = temp("orbit-snap-");
    git(d, "config", "diff.noprefix", "true");
    git(d, "config", "diff.mnemonicPrefix", "true");
    writeFileSync(join(d, "new.txt"), "new\n");
    const diff = join(out, "diff");
    await snapshotProject(d, join(out, "ws"), diff);
    expect(readFileSync(diff, "utf8")).toContain("diff --git a/new.txt b/new.txt");
    git(d, "apply", "--cached", "--check", diff);
  });

  it("rejects staged removal of a previously tracked state file from the diff", async () => {
    const d = repo();
    const out = temp("orbit-snap-");
    const local = join(d, ".state");
    mkdirSync(local);
    writeFileSync(join(local, "fixture"), "retired fixture\n");
    git(d, "add", ".state/fixture");
    git(
      d,
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=test@example.org",
      "commit",
      "-qm",
      "fixture",
    );
    git(d, "update-index", "--force-remove", ".state/fixture");
    writeFileSync(join(d, ".gitignore"), ".state/\n");
    await expect(
      snapshotProject(d, join(out, "ws"), join(out, "diff"), {
        home: local,
        data: out,
      }),
    ).rejects.toThrow(/snapshot.*ORBIT_HOME/);
    expect(existsSync(join(out, "diff"))).toBe(false);
  });

  it("does not copy stale tracked children when a directory has become a link", async () => {
    const d = repo();
    const out = temp("orbit-snap-");
    const outside = temp("orbit-snap-elsewhere-");
    renameSync(join(d, "src"), join(outside, "src"));
    symlinkSync(join(outside, "src"), join(d, "src"));
    const snap = await snapshotProject(d, join(out, "ws"), join(out, "diff"));
    expect(snap.fileCount).toBe(2);
    expect(snap.changedFiles).toEqual(["src", "src/a.py"]);
    expect(readFileSync(join(outside, "src/a.py"), "utf8")).toBe("print(1)\n");
  });

  it("settles other copies before returning a failure to the Run cleanup path", async () => {
    const d = repo();
    const out = temp("orbit-snap-");
    writeFileSync(join(d, "untracked"), "ok\n");
    let inFlight = 0;
    let peak = 0;
    vi.mocked(copyFile).mockImplementation(async (src) => {
      if (src === join(d, "src/a.py")) throw new Error("copy interrupted");
      peak = Math.max(peak, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight--;
    });
    try {
      await expect(snapshotProject(d, join(out, "ws"), join(out, "diff"))).rejects.toThrow(
        "copy interrupted",
      );
      expect(inFlight).toBe(0);
      expect(peak).toBeGreaterThan(1);
      expect(existsSync(join(out, "diff"))).toBe(false);
    } finally {
      vi.mocked(copyFile).mockReset();
    }
  });

  it.each(["home", "data"])(
    "keeps visible Orbit %s files out of repository snapshots",
    async (kind) => {
      const d = repo();
      const other = temp("orbit-reserved-directories-");
      const local = join(d, ".local");
      const paths = orbitPaths(
        kind === "home"
          ? { ORBIT_HOME: local, ORBIT_DATA: join(other, "disk") }
          : { ORBIT_HOME: join(other, "state"), ORBIT_DATA: local },
      );
      ensureHome(paths);
      const store = new Store(paths.db);
      const runs = new RunService({
        store,
        paths,
        shim: ["fixture"],
        probe: async () => ({
          node: paths.node,
          probedAt: new Date().toISOString(),
          gpus: [],
          gpuError: null,
          devices: [],
          cpu: { count: 4, load1: 0, busy: 0 },
          memory: { totalGB: 8, availableGB: 8 },
          disk: { path: paths.data, totalGB: 10, freeGB: 10 },
        }),
      });
      await runs.stop();
      const spec = {
        project: join(d, "src"),
        backend: "process" as const,
        command: ["true"],
        resources: { gpus: 0, cpus: 1, memGB: 1 },
      };
      const marker = join(local, "fixture");
      try {
        if (kind === "data") {
          const empty = await runs.check(spec);
          expect(empty.checks).toContainEqual(
            expect.objectContaining({ name: "project", ok: false }),
          );
          expect(readdirSync(local)).toEqual([]);
        }
        writeFileSync(marker, "unrelated data\n");
        const { checks } = await runs.check(spec);
        expect(checks).toContainEqual(expect.objectContaining({ name: "project", ok: false }));
        await expect(runs.submit(spec)).rejects.toThrow(/snapshot.*ORBIT_(HOME|DATA)/);
        expect(store.listRuns()).toHaveLength(0);
        if (existsSync(paths.runs)) expect(readdirSync(paths.runs)).toEqual([]);
        expect(readFileSync(marker, "utf8")).toBe("unrelated data\n");
        writeFileSync(join(d, ".gitignore"), "data/\n.local/\n");
        const run = await runs.submit(spec);
        expect(run.code?.changedFiles).toEqual([".gitignore"]);
        expect(existsSync(join(runs.dirs(run.id).workspace, ".local"))).toBe(false);
        expect(readFileSync(runs.dirs(run.id).diff, "utf8")).not.toContain("unrelated data");
      } finally {
        store.close();
      }
    },
  );

  it.each([false, true])(
    "records same-size edits when file and index timestamps match (linked worktree: %s)",
    async (linked) => {
      const original = repo();
      const out = temp("orbit-snap-");
      const d = linked ? join(out, "worktree") : original;
      if (linked) git(original, "worktree", "add", "--detach", d);
      git(d, "config", "core.trustctime", "false");
      git(d, "config", "core.checkStat", "minimal");
      const file = join(d, "src/a.py");
      const timestamp = new Date("2020-01-01T00:00:00Z");
      utimesSync(file, timestamp, timestamp);
      git(d, "add", "src/a.py");
      const indexPath = git(d, "rev-parse", "--path-format=absolute", "--git-path", "index").trim();
      // Model a same-tick, same-size edit; Git must compare content for a racily clean entry.
      utimesSync(indexPath, timestamp, timestamp);
      writeFileSync(file, "print(2)\n");
      utimesSync(file, timestamp, timestamp);
      const index = readFileSync(indexPath);
      const objects = git(d, "count-objects", "-v");

      const snap = await snapshotProject(d, join(out, "ws"), join(out, "code.diff"));

      expect(snap.changedFiles).toEqual(["src/a.py"]);
      expect(snap.dirty).toBe(true);
      expect(readFileSync(join(out, "ws/src/a.py"), "utf8")).toBe("print(2)\n");
      expect(readFileSync(join(out, "code.diff"), "utf8")).toContain("+print(2)");
      expect(readFileSync(indexPath)).toEqual(index);
      expect(statSync(indexPath).mtime).toEqual(timestamp);
      expect(git(d, "count-objects", "-v")).toBe(objects);
    },
  );

  it.each(["assume-unchanged", "skip-worktree"])(
    "captures edits hidden by --%s without changing Git's flags",
    async (flag) => {
      const d = repo();
      const out = temp("orbit-snap-");
      git(d, "update-index", `--${flag}`, "src/a.py");
      const index = readFileSync(join(d, ".git/index"));
      writeFileSync(join(d, "src/a.py"), "print(2)\n");
      writeFileSync(join(d, ".gitignore"), "data/\nsrc/\n");
      const snap = await snapshotProject(d, join(out, "ws"), join(out, "diff"));
      expect(snap.changedFiles).toEqual([".gitignore", "src/a.py"]);
      expect(readFileSync(join(d, ".git/index"))).toEqual(index);
      const replay = repo();
      git(replay, "apply", join(out, "diff"));
      expect(readFileSync(join(replay, "src/a.py"), "utf8")).toBe("print(2)\n");
    },
  );

  it("does not publish a new shared index when a split index would be rewritten", async () => {
    const d = repo();
    const out = temp("orbit-snap-");
    git(d, "config", "core.splitIndex", "true");
    git(d, "update-index", "--split-index");
    const before = indices(d);
    expect(before.length).toBeGreaterThan(1);
    const objects = git(d, "count-objects", "-v");
    for (let i = 0; i < 16; i++) writeFileSync(join(d, `new-${i}`), "new\n");
    const snap = await snapshotProject(d, join(out, "ws"), join(out, "diff"));
    expect(snap.changedFiles).toHaveLength(16);
    expect(indices(d)).toEqual(before);
    expect(git(d, "count-objects", "-v")).toBe(objects);
  });

  it("removes sparse checkout omissions when replaying the patch against HEAD", async () => {
    const d = repo();
    const out = temp("orbit-snap-");
    const replay = join(out, "full");
    mkdirSync(join(d, "extra"));
    writeFileSync(join(d, "extra/b.py"), "not selected\n");
    git(d, "add", ".");
    git(d, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "full");
    git(d, "worktree", "add", "--detach", replay);
    git(d, "sparse-checkout", "init", "--cone", "--sparse-index");
    git(d, "sparse-checkout", "set", "src");
    expect(existsSync(join(d, "extra/b.py"))).toBe(false);
    const snap = await snapshotProject(d, join(out, "ws"), join(out, "diff"));
    expect(snap.changedFiles).toEqual(["extra/b.py"]);
    expect(existsSync(join(out, "ws/extra/b.py"))).toBe(false);
    git(replay, "apply", join(out, "diff"));
    expect(existsSync(join(replay, "extra/b.py"))).toBe(false);
  });

  it("copies tracked + untracked files, skips ignored ones, and records the diff", async () => {
    const d = repo();
    writeFileSync(join(d, "src/a.py"), "print(2)\n");
    writeFileSync(join(d, "new.txt"), "hello\n");
    mkdirSync(join(d, "data"));
    writeFileSync(join(d, "data/big.bin"), "x");
    const out = temp("orbit-snap-");
    writeFileSync(join(d, "large.bin"), Buffer.alloc(1024 * 1024));
    const objects = git(d, "count-objects", "-v");
    const index = readFileSync(join(d, ".git/index"));
    const snap = await snapshotProject(join(d, "src"), join(out, "ws"), join(out, "code.diff"));
    expect(snap.subdir).toBe("src");
    expect(snap.dirty).toBe(true);
    expect(snap.changedFiles.sort()).toEqual(["large.bin", "new.txt", "src/a.py"]);
    expect(snap.skippedSubmodules).toEqual([]);
    expect(readFileSync(join(out, "ws/src/a.py"), "utf8")).toBe("print(2)\n");
    expect(existsSync(join(out, "ws/new.txt"))).toBe(true);
    expect(existsSync(join(out, "ws/data/big.bin"))).toBe(false);
    const diff = readFileSync(join(out, "code.diff"), "utf8");
    expect(diff).toContain("+print(2)");
    expect(diff).toContain("+hello");
    expect(diff).toContain("GIT binary patch");
    expect(git(d, "count-objects", "-v")).toBe(objects);
    expect(readFileSync(join(d, ".git/index"))).toEqual(index);
    const scratch = await vi.mocked(mkdtemp).mock.results.at(-1)?.value;
    expect(dirname(String(scratch))).toBe(out);
    expect(existsSync(String(scratch))).toBe(false);
    // The real index is untouched: new.txt is still untracked.
    expect(execFileSync("git", ["-C", d, "status", "--porcelain"], { encoding: "utf8" })).toContain(
      "?? new.txt",
    );
  });

  it("reports a clean tree and rejects non-repositories", async () => {
    const d = repo();
    const out = temp("orbit-snap-");
    const snap = await snapshotProject(d, join(out, "ws"), join(out, "code.diff"));
    expect(snap.dirty).toBe(false);
    expect(snap.commit).toMatch(/^[0-9a-f]{40}$/);
    await expect(snapshotProject(tmpdir(), join(out, "x"), join(out, "y"))).rejects.toThrow(
      /not inside a git/,
    );
  });

  it("isolates objects for linked worktrees and repositories without commits", async () => {
    const d = repo();
    const out = temp("orbit-snap-");
    const worktree = join(out, "worktree");
    git(d, "worktree", "add", "--detach", worktree);
    const unborn = temp("orbit-unborn-");
    git(unborn, "init", "-q");
    const sha256 = temp("orbit-unborn-");
    git(sha256, "init", "-q", "--object-format=sha256");
    for (const [i, project] of [worktree, unborn, sha256].entries()) {
      writeFileSync(join(project, "new.txt"), "untracked fixture\n");
      const objects = git(project, "count-objects", "-v");
      const snap = await snapshotProject(project, join(out, `ws-${i}`), join(out, `diff-${i}`));
      expect(snap.commit === null).toBe(project !== worktree);
      expect(snap.changedFiles).toEqual(["new.txt"]);
      expect(git(project, "count-objects", "-v")).toBe(objects);
    }
  });

  it("preserves gitlinks in HEAD and a staged file-to-submodule change without copying contents", async () => {
    const d = repo();
    const out = temp("orbit-snap-");
    const original = git(d, "rev-parse", "HEAD").trim();
    git(d, "update-index", "--add", "--cacheinfo", `160000,${original},lib`);
    git(d, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "submodule");
    const clean = await snapshotProject(d, join(out, "ws"), join(out, "diff"));
    expect(clean.changedFiles).toEqual([]);
    expect(clean.skippedSubmodules).toEqual(["lib"]);
    git(d, "rm", "src/a.py");
    git(d, "update-index", "--add", "--cacheinfo", `160000,${original},src/a.py`);
    mkdirSync(join(d, "src/a.py"), { recursive: true });
    writeFileSync(join(d, "src/a.py/content"), "omitted\n");
    const staged = await snapshotProject(d, join(out, "next"), join(out, "next.diff"));
    expect(staged.changedFiles).toEqual(["src/a.py"]);
    expect(staged.skippedSubmodules).toEqual(["lib", "src/a.py"]);
    expect(existsSync(join(out, "next/src/a.py"))).toBe(false);
    expect(readFileSync(join(out, "next.diff"), "utf8")).toBe(
      git(d, "diff", "--cached", "--binary"),
    );
  });

  it("removes the temporary index and objects when git add fails", async () => {
    const d = repo();
    const out = temp("orbit-snap-");
    git(d, "config", "filter.fixture.clean", "false");
    git(d, "config", "filter.fixture.required", "true");
    writeFileSync(join(d, ".gitattributes"), "*.py filter=fixture\n");
    writeFileSync(join(d, "src/a.py"), "changed\n");
    const objects = git(d, "count-objects", "-v");
    await expect(snapshotProject(d, join(out, "ws"), join(out, "diff"))).rejects.toThrow(
      "git add (temp index) failed",
    );
    const scratch = await vi.mocked(mkdtemp).mock.results.at(-1)?.value;
    expect(dirname(String(scratch))).toBe(out);
    expect(existsSync(String(scratch))).toBe(false);
    expect(git(d, "count-objects", "-v")).toBe(objects);
  });

  it("records untracked nested repositories returned as directories by ls-files", async () => {
    const d = repo();
    const child = join(d, "embedded");
    mkdirSync(child);
    git(child, "init", "-q");
    writeFileSync(join(child, "contents.txt"), "nested fixture\n");
    git(child, "add", ".");
    git(child, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "fixture");
    const out = temp("orbit-snap-");
    const objects = git(d, "count-objects", "-v");
    const snap = await snapshotProject(d, join(out, "ws"), join(out, "diff"));
    expect(snap.skippedSubmodules).toEqual(["embedded"]);
    expect(existsSync(join(out, "ws/embedded"))).toBe(false);
    expect(git(d, "count-objects", "-v")).toBe(objects);
  });

  it("records skipped submodules and exposes their warning through events, the client and CLI", async () => {
    const d = repo();
    const child = join(d, "lib");
    mkdirSync(child);
    git(child, "init", "-q");
    writeFileSync(join(child, "contents.txt"), "not snapshotted\n");
    git(child, "add", ".");
    git(child, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "fixture");
    git(
      d,
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${git(child, "rev-parse", "HEAD").trim()},lib`,
    );
    const home = temp("orbit-snapshot-api-");
    const paths = orbitPaths({ ORBIT_HOME: home });
    ensureHome(paths);
    const store = new Store(paths.db);
    const runs = new RunService({
      store,
      paths,
      shim: ["fixture"],
      probe: async () => ({
        node: paths.node,
        probedAt: new Date().toISOString(),
        gpus: [],
        gpuError: null,
        devices: [],
        cpu: { count: 4, load1: 0, busy: 0 },
        memory: { totalGB: 8, availableGB: 8 },
        disk: { path: home, totalGB: 10, freeGB: 10 },
      }),
    });
    // Submission is real; scheduling stays stopped and the resource probe is an explicit fixture.
    await runs.stop();
    try {
      const run = await runs.submit({
        project: d,
        backend: "process",
        command: ["true"],
        resources: { gpus: 0, cpus: 1, memGB: 1 },
      });
      expect(run.code?.skippedSubmodules).toEqual(["lib"]);
      expect(existsSync(join(runs.dirs(run.id).workspace, "lib"))).toBe(false);
      expect(runs.events(run.id)).toContainEqual(
        expect.objectContaining({
          kind: "warning",
          message: "submodule contents are not snapshotted: lib",
        }),
      );
      const app = createApp({ token: "fixture", runs } as AppDeps);
      vi.stubGlobal("fetch", (input: string, init: RequestInit) => app.request(input, init));
      const client = new OrbitClient({ url: "http://orbit.test", token: "fixture", pid: 0 });
      const fetched = await client.get(run.id);
      expect(fetched.code?.skippedSubmodules).toEqual(["lib"]);
      expect(formatRun(fetched)).toContain("warning  submodule contents are not snapshotted: lib");
      const { skippedSubmodules: _, ...old } = run.code as CodeSnapshot;
      expect(CodeSnapshot.parse(old).skippedSubmodules).toEqual([]);
      rmSync(child, { recursive: true });
      const missing = await snapshotProject(d, join(home, "uninitialized"), join(home, "diff"));
      expect(missing.skippedSubmodules).toEqual(["lib"]);
    } finally {
      vi.unstubAllGlobals();
      store.close();
    }
  });
});

describe("gitSource", () => {
  it.each([false, true])(
    "keeps the index unchanged and scopes dirty to the directory (split: %s)",
    async (split) => {
      const d = repo();
      git(d, "tag", "v1");
      if (split) {
        git(d, "config", "core.splitIndex", "true");
        git(d, "update-index", "--split-index");
      }
      const before = indices(d);
      const subdir = join(d, "src");
      const timestamp = new Date("2020-01-01T00:00:00Z");
      utimesSync(join(subdir, "a.py"), timestamp, timestamp);
      writeFileSync(join(subdir, "untracked"), "ignored by the fingerprint\n");
      expect(await gitSource(d)).toMatchObject({ describe: "v1", dirty: false });
      expect(indices(d)).toEqual(before);
      writeFileSync(join(d, ".gitignore"), "changed\n");
      expect(await gitSource(subdir)).toMatchObject({ describe: "v1-dirty", dirty: false });
      expect(await gitSource(d)).toMatchObject({ describe: "v1-dirty", dirty: true });
      writeFileSync(join(subdir, "a.py"), "print(2)\n");
      expect(await gitSource(subdir)).toMatchObject({ describe: "v1-dirty", dirty: true });
      expect(indices(d)).toEqual(before);
    },
  );

  it("records the commit, tag and tracked changes of a benchmark checkout", async () => {
    const d = repo();
    execFileSync("git", ["-C", d, "tag", "v0.1"]);
    const clean = await gitSource(join(d, "src"));
    expect(clean).toMatchObject({ describe: "v0.1", dirty: false });
    expect(clean?.commit).toMatch(/^[0-9a-f]{40}$/);
    writeFileSync(join(d, "untracked.txt"), "x\n");
    expect((await gitSource(d))?.dirty).toBe(false);
    writeFileSync(join(d, "src/a.py"), "print(3)\n");
    expect(await gitSource(d)).toMatchObject({ describe: "v0.1-dirty", dirty: true });
    expect(await gitSource(temp("orbit-nogit-"))).toBeNull();
  });
});
