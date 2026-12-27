import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerConfig } from "../src/cli/config.ts";
import { prepareOutputFile } from "../src/cli/options.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { DEFAULT_SAMPLING, loadSampling } from "../src/config/sampling.ts";
import { acquireProcessLock } from "../src/lib/lock.ts";
import { preparePrivateRecord, stageFile, writePrivateFile } from "../src/lib/safe-fs.ts";

// Faults and competing publications are injected at the filesystem boundary.
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    writeFileSync: vi.fn(fs.writeFileSync),
    linkSync: vi.fn(fs.linkSync),
    existsSync: vi.fn(fs.existsSync),
  };
});

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(join(tmpdir(), "orbit-first-write-"));
});
afterEach(() => {
  vi.mocked(fs.writeFileSync).mockReset();
  vi.mocked(fs.linkSync).mockReset();
  vi.mocked(fs.existsSync).mockReset();
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

function saveData(state: string, data: string) {
  const program = new Command();
  registerConfig(program, () => orbitPaths({ ORBIT_HOME: state }));
  return program.parseAsync(["config", "data", data], { from: "user" });
}

it.each([false, true])(
  "delays data directory creation on a short config write (existing %s)",
  async (existing) => {
    const state = join(home, "state");
    const data = join(home, "external", "new");
    const file = join(state, "config.json");
    const original = '{"maxConcurrentDockerRuns":2}';
    if (existing) {
      fs.mkdirSync(state);
      fs.writeFileSync(file, original);
    }
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { writeFileSync } = await vi.importActual<typeof fs>("node:fs");
    vi.mocked(fs.writeFileSync).mockImplementation((path, content, options) => {
      if (!String(content).includes('"dataDir"')) return writeFileSync(path, content, options);
      writeFileSync(path, "{", options);
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    });
    await expect(saveData(state, data)).rejects.toThrow("disk full");
    expect(log).not.toHaveBeenCalled();
    expect(fs.existsSync(join(home, "external"))).toBe(false);
    expect(fs.readdirSync(state)).toEqual(existing ? ["config.json"] : []);
    if (existing) expect(fs.readFileSync(file, "utf8")).toBe(original);

    vi.mocked(fs.writeFileSync).mockReset();
    await saveData(state, data);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(data));
    expect(fs.readdirSync(data)).toEqual([]);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
      ...(existing ? { maxConcurrentDockerRuns: 2 } : {}),
      dataDir: data,
    });
  },
);

it("keeps the current config if the destination is occupied before publication", async () => {
  const state = join(home, "state");
  const data = join(home, "external");
  const file = join(state, "config.json");
  fs.mkdirSync(state);
  fs.writeFileSync(file, "{}");
  const { writeFileSync } = await vi.importActual<typeof fs>("node:fs");
  vi.mocked(fs.writeFileSync).mockImplementation((path, content, options) => {
    writeFileSync(path, content, options);
    if (String(content).includes('"dataDir"')) writeFileSync(data, "user file", { flag: "wx" });
  });
  await expect(saveData(state, data)).rejects.toMatchObject({ code: "EEXIST" });
  expect(fs.readFileSync(data, "utf8")).toBe("user file");
  expect(fs.readdirSync(state)).toEqual(["config.json"]);
  expect(fs.readFileSync(file, "utf8")).toBe("{}");
});

it("skips directory preparation when the config changed during staging", async () => {
  const state = join(home, "state");
  const data = join(home, "external");
  const file = join(state, "config.json");
  const { writeFileSync } = await vi.importActual<typeof fs>("node:fs");
  vi.mocked(fs.writeFileSync).mockImplementation((path, content, options) => {
    writeFileSync(path, content, options);
    if (String(content).includes('"dataDir"')) writeFileSync(file, "{}", { flag: "wx" });
  });
  await expect(saveData(state, data)).rejects.toThrow("changed before publication");
  expect(fs.existsSync(data)).toBe(false);
  expect(fs.readdirSync(state)).toEqual(["config.json"]);
  expect(fs.readFileSync(file, "utf8")).toBe("{}");
});

it("works without procfs and leaves a detached directory alone", () => {
  const state = join(home, "state");
  const file = join(state, "record");
  const previous = join(home, "previous");
  fs.mkdirSync(state);
  vi.mocked(fs.existsSync).mockReturnValue(false);
  writePrivateFile(file, "old");
  const detach = () => {
    fs.renameSync(state, previous);
    fs.mkdirSync(state);
  };
  expect(() => writePrivateFile(file, "new", detach)).toThrow("changed before publication");
  expect(fs.readdirSync(state)).toEqual([]);
  expect(fs.readFileSync(join(previous, "record"), "utf8")).toBe("old");
});

it.each([true, false])(
  "keeps the previous export on a partial write (existing %s)",
  async (existing) => {
    const path = join(home, "study.yaml");
    if (existing) fs.writeFileSync(path, "original");
    async function* partial() {
      yield Buffer.from("incomplete");
      throw new Error("disk full");
    }
    {
      using scope = new DisposableStack();
      const save = prepareOutputFile(scope, path, "replace");
      if (!save) throw new Error("missing output");
      await expect(save(partial())).rejects.toThrow("disk full");
    }
    expect(fs.readdirSync(home)).toEqual(existing ? ["study.yaml"] : []);
    if (existing) expect(fs.readFileSync(path, "utf8")).toBe("original");
  },
);

it("leaves a different file at the temporary name after closing the writer", () => {
  const target = join(home, "download");
  {
    using scope = new DisposableStack();
    const stage = stageFile(scope, target);
    const fd = fs.openSync(stage.tmp, "wx");
    try {
      using _writing = stage.track(fd);
      fs.writeFileSync(fd, "bytes");
    } finally {
      fs.closeSync(fd);
    }
    fs.unlinkSync(stage.tmp);
    fs.writeFileSync(stage.tmp, "replacement");
    expect(() => stage.publish("create")).toThrow("changed before publication");
  }
  expect(fs.existsSync(target)).toBe(false);
  const remaining = fs.readdirSync(home);
  expect(remaining).toHaveLength(1);
  expect(fs.readFileSync(join(home, remaining[0] as string), "utf8")).toBe("replacement");
});

it.each(["sampling.json", "daemon.lock"])(
  "leaves no partial %s or candidate on a short write and allows a retry",
  async (name) => {
    const file = join(home, name);
    const sibling = `${file}.unrelated`;
    fs.writeFileSync(sibling, "preserve");
    const { writeFileSync } = await vi.importActual<typeof fs>("node:fs");
    vi.mocked(fs.writeFileSync).mockImplementationOnce((path, data, options) => {
      writeFileSync(path, String(data).slice(0, 24), options);
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    });
    const create = () =>
      name === "sampling.json" ? loadSampling(home, true, {}) : acquireProcessLock(file);
    expect(create).toThrow("disk full");
    expect(fs.readdirSync(home)).toEqual([`${name}.unrelated`]);
    expect(fs.readFileSync(sibling, "utf8")).toBe("preserve");
    const result = create();
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(file).nlink).toBe(1);
    if (typeof result === "function") result();
    else expect(result).toEqual(DEFAULT_SAMPLING);
  },
);

it.each(['{"hostSec":13}', "{"])(
  "validates a concurrent sampling file %s in place",
  async (raw) => {
    const file = join(home, "sampling.json");
    const { linkSync } = await vi.importActual<typeof fs>("node:fs");
    vi.mocked(fs.linkSync).mockImplementationOnce((candidate, target) => {
      expect(JSON.parse(fs.readFileSync(candidate, "utf8"))).toEqual(DEFAULT_SAMPLING);
      fs.writeFileSync(file, raw, { flag: "wx" });
      linkSync(candidate, target);
    });
    const initialize = () => loadSampling(home, true, {});
    if (raw === "{") expect(initialize).toThrow("not valid JSON");
    else expect(initialize()).toEqual({ ...DEFAULT_SAMPLING, hostSec: 13 });
    expect(fs.readFileSync(file, "utf8")).toBe(raw);
    expect(fs.readdirSync(home)).toEqual(["sampling.json"]);
  },
);

it("never publishes or removes another file at a candidate name", () => {
  const file = join(home, "daemon.lock");
  const candidate = `${file}.test`;
  {
    using scope = new DisposableStack();
    const claim = preparePrivateRecord(scope, file, "owner", "test");
    fs.renameSync(candidate, join(home, "moved"));
    fs.writeFileSync(candidate, "other");
    expect(claim).toThrow("changed before publication");
    expect(() => preparePrivateRecord(scope, file, "new", "test")).toThrow(/EEXIST/);
  }
  expect(fs.existsSync(file)).toBe(false);
  expect(fs.readFileSync(candidate, "utf8")).toBe("other");
});
