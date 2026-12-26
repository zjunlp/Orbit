import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { convertClaudeTrajectory } from "../src/sessions/claude.ts";
import { saveTrajectory } from "../src/sessions/trajectory.ts";

// Keep real files and conversion. Inject only short writes and publication races.
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, writeFileSync: vi.fn(fs.writeFileSync), linkSync: vi.fn(fs.linkSync) };
});

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), "orbit-media-"));
});
afterEach(() => {
  vi.mocked(fs.writeFileSync).mockReset();
  vi.mocked(fs.linkSync).mockReset();
  fs.rmSync(root, { force: true, recursive: true });
});

function fixture(data = Buffer.from("fixture")) {
  const result = convertClaudeTrajectory(
    JSON.stringify({
      type: "user",
      message: {
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: data.toString("base64") },
          },
        ],
      },
    }),
  );
  const dir = join(root, "orbit", "trajectory");
  const [asset] = result.media;
  if (!asset) throw new Error("fixture did not produce an image");
  const target = join(dir, asset.path);
  const save = () =>
    saveTrajectory(root, { ...result, file: join(root, "session.jsonl") }, null, (s) => s);
  return { data, dir, target, save };
}

it.each(["image", "document"])(
  "keeps a short %s write unpublished and accepts a complete retry",
  async (part) => {
    const { writeFileSync } = await vi.importActual<typeof fs>("node:fs");
    const f = fixture(Buffer.alloc(1024 * 1024 + 1, 65));
    vi.mocked(fs.writeFileSync).mockImplementation((path, data, options) => {
      if (part === "document" && !String(path).endsWith("trajectory.json"))
        return writeFileSync(path, data, options);
      writeFileSync(path, f.data.subarray(0, 4096), options);
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    });
    await expect(f.save()).rejects.toMatchObject({ code: "ENOSPC" });
    expect(fs.readdirSync(f.dir)).toEqual(["media"]);
    expect(fs.readdirSync(join(f.dir, "media"))).toEqual([]);
    vi.mocked(fs.writeFileSync).mockReset();
    await f.save();
    const original = fs.statSync(f.target, { bigint: true });
    await Promise.all([f.save(), f.save()]);
    expect(fs.statSync(f.target, { bigint: true })).toMatchObject({
      ino: original.ino,
      mtimeNs: original.mtimeNs,
      nlink: 1n,
    });
    expect(fs.readFileSync(f.target).equals(f.data)).toBe(true);
    expect(fs.readdirSync(f.dir).sort()).toEqual(["media", "trajectory.json"]);
  },
);

it("keeps an exchanged staging directory out of publication and cleanup", async () => {
  const { writeFileSync } = await vi.importActual<typeof fs>("node:fs");
  const f = fixture();
  let moved = "";
  vi.mocked(fs.writeFileSync).mockImplementationOnce((path, data, options) => {
    writeFileSync(path, data, options);
    const stage = dirname(String(path));
    fs.renameSync(stage, join(root, "saved"));
    fs.mkdirSync(stage);
    moved = join(stage, "other");
    writeFileSync(moved, "keep");
  });
  await expect(f.save()).rejects.toThrow(/staging directory changed/);
  expect(fs.readFileSync(moved, "utf8")).toBe("keep");
  expect(fs.existsSync(f.target)).toBe(false);
});

it.each(["short", "symlink", "hardlink"])(
  "preserves a pre-existing %s and rejects the save",
  async (kind) => {
    const f = fixture();
    const other = join(root, "other");
    fs.writeFileSync(other, f.data);
    fs.mkdirSync(join(f.dir, "media"), { recursive: true });
    if (kind === "symlink") fs.symlinkSync(other, f.target);
    else if (kind === "hardlink") fs.linkSync(other, f.target);
    else fs.writeFileSync(f.target, f.data.subarray(0, 1));
    const before = fs.lstatSync(f.target, { bigint: true });
    await expect(f.save()).rejects.toThrow(/trajectory media/);
    expect(fs.lstatSync(f.target, { bigint: true })).toMatchObject({
      ino: before.ino,
      ctimeNs: before.ctimeNs,
    });
    expect(fs.readFileSync(other)).toEqual(f.data);
    expect(fs.existsSync(join(f.dir, "trajectory.json"))).toBe(false);
  },
);

it.each([true, false])(
  "checks the winner of concurrent publication (matches: %s)",
  async (matches) => {
    const f = fixture();
    const { linkSync } = await vi.importActual<typeof fs>("node:fs");
    const winner = matches ? f.data : Buffer.from("changed");
    vi.mocked(fs.linkSync).mockImplementationOnce((from, to) => {
      fs.writeFileSync(to, winner, { flag: "wx" });
      linkSync(from, to);
    });
    if (matches) await f.save();
    else await expect(f.save()).rejects.toThrow(/trajectory media differs/);
    expect(fs.readFileSync(f.target)).toEqual(winner);
  },
);

it("can publish on a filesystem without hard links", async () => {
  const f = fixture();
  vi.mocked(fs.linkSync).mockImplementationOnce(() => {
    throw Object.assign(new Error("unsupported"), { code: "EOPNOTSUPP" });
  });
  await f.save();
  expect(fs.readFileSync(f.target)).toEqual(f.data);
});
