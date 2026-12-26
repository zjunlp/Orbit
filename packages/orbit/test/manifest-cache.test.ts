// Real private directories, with an explicit double for Docker's task listing.
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MANIFEST_FILE, manifestAdapter } from "../src/bench/adapters/manifest.ts";
import { directoryIdentity } from "../src/lib/safe-fs.ts";

type DockerReply = {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: NodeJS.ErrnoException;
  signal?: NodeJS.Signals;
};
const docker = vi.hoisted(() => vi.fn<(file: string, args: string[]) => DockerReply>());
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawnSync: docker,
}));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, renameSync: vi.fn(fs.renameSync) };
});

const pinned = `sha256:${"a".repeat(64)}`;
let root: string;
let data: string;
let dir: string;
function bind(path: string) {
  vi.stubEnv("ORBIT_MANIFEST_DATA", path);
  vi.stubEnv("ORBIT_MANIFEST_DATA_ID", directoryIdentity(path, true));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "orbit-test-manifest-cache-"));
  vi.stubEnv("TMPDIR", root);
  data = join(root, "data");
  mkdirSync(data);
  bind(data);
  dir = join(data, "cache", "manifest-tasks");
  writeFileSync(
    join(root, MANIFEST_FILE),
    JSON.stringify({
      version: 1,
      image: pinned,
      tasks: { command: ["list"] },
      methods: { empty: { command: ["true"] } },
      result: { file: "score.json", score: { path: "score" } },
    }),
  );
  docker.mockReturnValue({ status: 0, stdout: '[{"id":"fresh"}]', stderr: "" });
});

afterEach(() => {
  docker.mockReset();
  vi.mocked(renameSync).mockReset();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function list() {
  return manifestAdapter.tasks({
    protocol: 1,
    op: "tasks",
    benchmark: { name: "fixture", path: root, config: {} },
  });
}

function useTag() {
  const file = join(root, MANIFEST_FILE);
  writeFileSync(file, readFileSync(file, "utf8").replace(pinned, "fixture:current"));
}

it("retains listings only on the selected data disk, without a shared temporary location", () => {
  const first = list();
  expect(list()).toEqual(first);
  expect(docker).toHaveBeenCalledTimes(1);
  expect(readdirSync(root).sort()).toEqual(["data", MANIFEST_FILE].sort());
  expect(lstatSync(dirname(dir)).mode & 0o777).toBe(0o700);
  expect(lstatSync(dir).mode & 0o777).toBe(0o700);
  const second = join(root, "second");
  mkdirSync(second);
  bind(second);
  docker.mockReturnValueOnce({ status: 0, stdout: '[{"id":"second"}]', stderr: "" });
  expect(list()[0]?.id).toBe("second");
  expect(list()[0]?.id).toBe("second");
  bind(data);
  expect(list()).toEqual(first);
  expect(docker).toHaveBeenCalledTimes(2);
});

it("does not write a cache without the daemon's reservation", () => {
  vi.stubEnv("ORBIT_MANIFEST_DATA_ID", undefined);
  list();
  list();
  expect(docker).toHaveBeenCalledTimes(2);
  expect(readdirSync(root).sort()).toEqual(["data", MANIFEST_FILE].sort());
  expect(readdirSync(data)).toEqual([]);
});

it("keeps both cold listings when a different key creates the private directories first", () => {
  const file = join(root, MANIFEST_FILE);
  const first = readFileSync(file, "utf8");
  const second = first.replace('"list"', '"list-other"');
  docker.mockImplementationOnce(() => {
    writeFileSync(file, second);
    expect(list()[0]?.id).toBe("fresh");
    writeFileSync(file, first);
    return { status: 0, stdout: '[{"id":"first"}]', stderr: "" };
  });
  expect(list()[0]?.id).toBe("first");
  expect(readdirSync(dir)).toHaveLength(2);
  expect(list()[0]?.id).toBe("first");
  writeFileSync(file, second);
  expect(list()[0]?.id).toBe("fresh");
  expect(docker).toHaveBeenCalledTimes(2);
});

it("leaves an earlier publisher's entry untouched on a concurrent miss for the same key", () => {
  docker.mockImplementationOnce(() => {
    expect(list()[0]?.id).toBe("fresh");
    return { status: 0, stdout: '[{"id":"slow"}]', stderr: "" };
  });
  expect(list()[0]?.id).toBe("slow");
  expect(list()[0]?.id).toBe("fresh");
  expect(readdirSync(dir)).toHaveLength(1);
  expect(docker).toHaveBeenCalledTimes(2);
});

it("leaves an exchanged data root alone, including during the Docker call", () => {
  const old = join(root, "previous");
  docker.mockImplementationOnce(() => {
    renameSync(data, old);
    mkdirSync(data);
    return { status: 0, stdout: '[{"id":"original"}]', stderr: "" };
  });
  expect(list()[0]?.id).toBe("original");
  expect(list()[0]?.id).toBe("fresh");
  expect(readdirSync(data)).toEqual([]);
  expect(readdirSync(old)).toEqual([]);
});

it("allows a bound alias but never reads or publishes through a redirected cache parent", () => {
  const alias = join(root, "alias");
  symlinkSync(data, alias);
  bind(alias);
  const { file, tasks } = populate();
  const other = join(root, "other");
  renameSync(dirname(dir), other);
  symlinkSync(other, dirname(dir));
  const text = JSON.stringify([{ ...tasks[0], id: "other" }]);
  writeFileSync(file, text);
  expect(list()).toEqual(tasks);
  expect(readFileSync(file, "utf8")).toBe(text);
  expect(docker).toHaveBeenCalledTimes(2);
});

it("lists against the inspected image and refreshes when a tag moves", () => {
  useTag();
  const launches: string[][] = [];
  const second = `sha256:${"b".repeat(64)}`;
  let current = pinned;
  docker.mockImplementation((_, args) => {
    if (args[0] === "image") return { status: 0, stdout: current, stderr: "" };
    launches.push(args);
    return {
      status: 0,
      stdout: JSON.stringify([{ id: current === pinned ? "first" : "second" }]),
      stderr: "",
    };
  });
  expect(list()[0]?.id).toBe("first");
  expect(list()[0]?.id).toBe("first");
  current = second;
  expect(list()[0]?.id).toBe("second");
  expect(launches.map((args) => args.at(-2))).toEqual([pinned, second]);
  expect(launches[0]?.[3]).not.toBe(launches[1]?.[3]);
});

it.each([null, "", "not-an-image", `${pinned}\n${pinned}`])(
  "bypasses the cache on unresolved tags (%j) and preserves the normal cold listing",
  (id) => {
    useTag();
    let listings = 0;
    docker.mockImplementation((_, args) => {
      if (args[0] === "image")
        return { status: id === null ? 1 : 0, stdout: id ?? "", stderr: "unresolved" };
      expect(args.at(-2)).toBe("fixture:current");
      return { status: 0, stdout: JSON.stringify([{ id: String(++listings) }]), stderr: "" };
    });
    expect(list()[0]?.id).toBe("1");
    expect(list()[0]?.id).toBe("2");
    expect(readdirSync(root).sort()).toEqual(["data", MANIFEST_FILE].sort());
    expect(readdirSync(data)).toEqual([]);
  },
);

it("shares a listing across aliases but never reuses it after failed inspection", () => {
  const first = list();
  useTag();
  docker.mockReturnValueOnce({ status: 0, stdout: pinned, stderr: "" });
  expect(list()).toEqual(first);
  expect(docker).toHaveBeenCalledTimes(2);
  docker.mockReturnValueOnce({ status: 1, stdout: "", stderr: "unresolved" });
  docker.mockReturnValueOnce({ status: 0, stdout: '[{"id":"new"}]', stderr: "" });
  expect(list()[0]?.id).toBe("new");
  docker.mockReturnValueOnce({ status: 0, stdout: pinned, stderr: "" });
  expect(list()).toEqual(first);
  expect(docker).toHaveBeenCalledTimes(5);
});

it.each([
  ["ETIMEDOUT", "timed out", "1"],
  ["ENOBUFS", "output exceeds 64 MiB", "0"],
  ["ETIMEDOUT", "timed out", ""],
])("checks the interrupted listing before cleanup (%s, %s, label %j)", (code, reason, label) => {
  const id = "f".repeat(64);
  docker.mockReturnValueOnce({
    status: null,
    stdout: "",
    stderr: "",
    error: Object.assign(new Error(code), { code }),
  });
  docker.mockReturnValueOnce({ status: 0, stdout: `${id} ${label}\n`, stderr: "" });
  expect(list).toThrow(reason);
  const calls = docker.mock.calls.map(([, args]) => args);
  const name = calls[0]?.[3];
  expect(name).toMatch(/^orbit-manifest-tasks-/);
  expect(calls[1]?.slice(0, 2)).toEqual(["container", "inspect"]);
  expect(calls[1]?.at(-1)).toBe(name);
  expect(calls.slice(2)).toEqual(label === "1" ? [["rm", "-f", "--volumes", id]] : []);
  expect(readdirSync(data)).toEqual([]);
});

it("reports an absent Docker CLI without attempting cleanup", () => {
  docker.mockReturnValueOnce({
    status: null,
    stdout: "",
    stderr: "",
    error: Object.assign(new Error("docker not found"), { code: "ENOENT" }),
  });
  expect(list).toThrow("docker not found");
  expect(docker).toHaveBeenCalledTimes(1);
});

function populate() {
  const tasks = list();
  const [name] = readdirSync(dir);
  expect(name).toMatch(/^[0-9a-f]{16}\.json$/);
  return { tasks, file: join(dir, name as string) };
}

it.each(["", "[", "{}", '[{"id":"incomplete"}]'])(
  "atomically repairs %j and reuses the result",
  (bad) => {
    const { tasks, file } = populate();
    expect(list()).toEqual(tasks);
    expect(docker).toHaveBeenCalledTimes(1);
    writeFileSync(file, bad);
    const previous = lstatSync(file);
    expect(list()).toEqual(tasks);
    expect(list()).toEqual(tasks);
    expect(docker).toHaveBeenCalledTimes(2);
    expect(lstatSync(file).ino).not.toBe(previous.ino);
    expect(lstatSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(tasks);
    expect(readdirSync(dir)).toHaveLength(1);
  },
);

it("returns a listing even if the cache directory is blocked", () => {
  mkdirSync(dirname(dir), { mode: 0o700 });
  writeFileSync(dir, "unrelated");
  expect(list()[0]?.id).toBe("fresh");
  expect(readFileSync(dir, "utf8")).toBe("unrelated");
});

it("validates cached and fresh tasks against the same unique ID contract", () => {
  const { tasks, file } = populate();
  const duplicate = JSON.stringify([...tasks, ...tasks]);
  writeFileSync(file, duplicate);
  docker.mockReturnValueOnce({ status: 0, stdout: '[{"id":"bad"},{"id":"bad"}]', stderr: "" });
  expect(list).toThrow("duplicate task ID: bad");
  expect(readFileSync(file, "utf8")).toBe(duplicate);
  expect(list()).toEqual(tasks);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(tasks);
});

it("keeps the result and removes the private temporary file if publication fails", () => {
  const { tasks, file } = populate();
  writeFileSync(file, "[");
  vi.mocked(renameSync).mockImplementationOnce(() => {
    throw new Error("publication failed");
  });
  expect(list()).toEqual(tasks);
  expect(readFileSync(file, "utf8")).toBe("[");
  expect(readdirSync(dir)).toHaveLength(1);
  expect(list()).toEqual(tasks);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(tasks);
});

it.each(["directory link", "file link", "hard link", "shared directory", "shared file"])(
  "never trusts or replaces a %s",
  (kind) => {
    const { tasks, file } = populate();
    const other = join(root, "other");
    const text = JSON.stringify([{ ...tasks[0], id: "untrusted" }]);
    writeFileSync(file, text);
    if (kind === "directory link") {
      renameSync(dir, other);
      symlinkSync(other, dir);
    } else if (kind === "file link") {
      renameSync(file, other);
      symlinkSync(other, file);
    } else if (kind === "hard link") linkSync(file, other);
    else if (kind === "shared directory") chmodSync(dir, 0o755);
    else chmodSync(file, 0o644);
    expect(list()).toEqual(tasks);
    expect(readFileSync(file, "utf8")).toBe(text);
    expect(docker).toHaveBeenCalledTimes(2);
  },
);

it("leaves a newer listing published by another adapter in place", () => {
  const { file, tasks } = populate();
  writeFileSync(file, "[");
  const next = [{ ...tasks[0], id: "other" }];
  docker.mockImplementationOnce(() => {
    const tmp = join(dir, "next");
    writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
    renameSync(tmp, file);
    return { status: 0, stdout: '[{"id":"fresh"}]', stderr: "" };
  });
  expect(list()).toEqual(tasks);
  expect(list()).toEqual(next);
  expect(docker).toHaveBeenCalledTimes(2);
});

it("surfaces failed listings and retries the next time", () => {
  const { file, tasks } = populate();
  writeFileSync(file, "[");
  docker.mockReturnValueOnce({ status: 1, stdout: "", stderr: "listing error" });
  expect(list).toThrow("listing tasks failed: listing error");
  expect(docker).toHaveBeenCalledTimes(2);
  expect(docker.mock.calls[0]?.[1][3]).not.toBe(docker.mock.calls[1]?.[1][3]);
  expect(readFileSync(file, "utf8")).toBe("[");
  expect(list()).toEqual(tasks);
});
