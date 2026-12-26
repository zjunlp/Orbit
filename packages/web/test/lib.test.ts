import { describe, expect, it, vi } from "vitest";
import { diffLineLimit, diffPage, parseDiff } from "../src/lib/diff.ts";
import { ema, stats } from "../src/lib/ema.ts";
import { folderError, folderTree } from "../src/lib/folders.ts";
import { canReadMoreLogs, collapseCR, stripAnsi, toLines } from "../src/lib/log.ts";

vi.mock("../src/lib/router.ts", () => ({ onLinkClick: vi.fn() }));

const PATCH = `diff --git a/train.py b/train.py
index 111..222 100644
--- a/train.py
+++ b/train.py
@@ -1,3 +1,4 @@
 import torch
-lr = 1e-3
+lr = 3e-4
+warmup = 100
 print(lr)
diff --git a/new.txt b/new.txt
new file mode 100644
--- /dev/null
+++ b/new.txt
@@ -0,0 +1 @@
+hello
diff --git a/img.png b/img.png
Binary files a/img.png and b/img.png differ
`;

describe("parseDiff", () => {
  it("parses files, statuses and counts", () => {
    const files = parseDiff(PATCH);
    expect(files.map((f) => [f.newPath, f.status, f.additions, f.deletions, f.binary])).toEqual([
      ["train.py", "modified", 2, 1, false],
      ["new.txt", "added", 1, 0, false],
      ["img.png", "modified", 0, 0, true],
    ]);
  });
  it("pairs deletions with additions in split rows", () => {
    const f = parseDiff(PATCH)[0];
    if (!f) throw new Error("Missing file");
    const rows = diffPage(PATCH, f, true, 1).hunks[0]?.rows ?? [];
    const changed = rows.find((r) => r.left?.type === "del");
    expect(changed?.right?.text).toBe("lr = 3e-4");
  });
  it("decodes Git's UTF-8 octal quoting on binary, deleted and renamed files", () => {
    const name = String.raw`\344\273\243\347\240\201 #%.ts`;
    const files = parseDiff(`diff --git "a/${name}" "b/${name}"
GIT binary patch
diff --git "a/${name}" "b/${name}"
deleted file mode 100644
--- "a/${name}"
+++ /dev/null
diff --git a/path with spaces "b/${name}"
rename from path with spaces
rename to "${name}"
`);
    expect(files[0]).toMatchObject({ binary: true, newPath: "代码 #%.ts" });
    expect(files[1]).toMatchObject({ status: "deleted", oldPath: "代码 #%.ts" });
    expect(files[2]).toMatchObject({
      status: "renamed",
      oldPath: "path with spaces",
      newPath: "代码 #%.ts",
    });
  });
  it("pairs first, then pages and keeps line numbers and hunk context in both modes", () => {
    const changes = (sign: string, count: number) =>
      Array.from({ length: count }, (_, i) => `${sign}line${i}\n`).join("");
    const patch = `diff --git a/x b/x
@@ -10,205 +20,204 @@ block
 before
${changes("-", 203)}${changes("+", 202)} after
@@ -999 +888 @@ other
-old
\\ No newline at end of file
+new`;
    const file = parseDiff(patch)[0];
    if (!file) throw new Error("Missing file");
    const split = diffPage(patch, file, true, 2);
    expect(split.count).toBe(206);
    expect(split.hunks[0]?.header).toContain("block");
    expect(split.hunks[0]?.rows[0]).toMatchObject({
      left: { text: "line199", old: 210 },
      right: { text: "line199", new: 220 },
    });
    expect(split.hunks[0]?.rows[3]).toMatchObject({
      left: { text: "line202", old: 213 },
      right: null,
    });
    expect(split.hunks[0]?.rows[4]?.left).toMatchObject({ text: "after", old: 214, new: 223 });
    expect(split.hunks[1]?.rows[0]).toMatchObject({
      left: { text: "old", old: 999 },
      right: { text: "new", new: 888 },
    });
    const unified = diffPage(patch, file, false, 2);
    expect(unified.count).toBe(409);
    expect(unified.hunks[0]?.rows[0]).toMatchObject({
      left: { text: "line199", old: 210 },
      right: null,
    });
    expect(unified.hunks[0]?.rows[4]).toMatchObject({
      left: null,
      right: { text: "line0", new: 21 },
    });
    expect(diffPage(patch, file, false, 3).hunks[1]?.rows[1]?.right).toMatchObject({
      text: "new",
      new: 888,
    });
  });
  it("marks oversized lines and does not borrow line numbers after a malformed header", () => {
    const patch = `diff --git a/x b/x\n@@ -1 +1 @@\n+${"x".repeat(diffLineLimit + 1)}\n@@ broken\n+wrong\n`;
    const file = parseDiff(patch)[0];
    if (!file) throw new Error("Missing file");
    expect(file).toMatchObject({ longLines: true, incomplete: true, additions: 1 });
    expect(diffPage(patch, file, false, 1).hunks[0]?.rows[0]?.right?.text).toBe(
      `${"x".repeat(diffLineLimit)}…`,
    );
  });
});

describe("log", () => {
  it("pauses at a withheld secret tail but continues through redacted empty windows", () => {
    expect(canReadMoreLogs({ offset: 0, next: 20, size: 100, text: "", eof: false })).toBe(true);
    expect(canReadMoreLogs({ offset: 80, next: 80, size: 100, text: "", eof: false })).toBe(false);
    expect(
      canReadMoreLogs({ offset: 80, next: 100, size: 100, text: "[redacted]", eof: true }),
    ).toBe(false);
  });
  it("collapses carriage-return progress bars", () => {
    expect(collapseCR("10%\r50%\r100%")).toBe("100%");
  });
  it("strips ansi and classifies lines", () => {
    expect(stripAnsi("\x1b[31mred\x1b[0m")).toBe("red");
    const lines = toLines("[orbit] started\nTraceback (most recent call last):\nok", 5);
    expect(lines.map((l) => [l.n, l.kind])).toEqual([
      [5, "sys"],
      [6, "err"],
      [7, "out"],
    ]);
  });
});

describe("ema", () => {
  it("is debiased and identity at weight 0", () => {
    expect(ema([1, 2, 3], 0)).toEqual([1, 2, 3]);
    expect(ema([5, 5, 5], 0.9)[0]).toBeCloseTo(5);
  });
  it("computes stats", () => {
    const s = stats([1, 2, 3]);
    expect([s.min, s.max, s.mean]).toEqual([1, 3, 2]);
    expect(s.std).toBeCloseTo(1);
  });
});

describe("report paths", () => {
  it("joins relative paths inside the run and refuses to climb out", async () => {
    const { joinPath } = await import("../src/components/Markdown.tsx");
    expect(joinPath("collected/task/report", "images/fig1.png")).toBe(
      "collected/task/report/images/fig1.png",
    );
    expect(joinPath("a/b", "./../c.png")).toBe("a/c.png");
    expect(joinPath("", "../x")).toBeNull();
  });

  it("puts report/report.md first among Markdown outputs", async () => {
    const { reportCandidates } = await import("../src/lib/report.ts");
    const f = (path: string) => ({ path, bytes: 1, mtime: "" });
    const a = {
      files: [
        f("collected/task/INSTRUCTIONS.md"),
        f("collected/task/outputs/notes.md"),
        f("collected/task/report/report.md"),
        f("x.png"),
      ],
      truncated: false,
    };
    expect(reportCandidates(a)).toEqual([
      "collected/task/report/report.md",
      "collected/task/outputs/notes.md",
      "collected/task/INSTRUCTIONS.md",
    ]);
  });
});

describe("review kinds", () => {
  it("renders known kinds, falls back for unknown ones and says so", async () => {
    const { resolveKind, extraFields, showValue, KNOWN_KINDS } = await import(
      "../src/lib/review.ts"
    );
    const { REVIEW_KINDS } = await import("../../orbit/src/contracts/index.ts");
    expect([...KNOWN_KINDS]).toEqual([...REVIEW_KINDS]);
    expect(resolveKind({ kind: "markdown", path: "r.txt" })).toEqual({
      kind: "markdown",
      note: null,
    });
    expect(resolveKind({ kind: "notebook", fallback: "json", path: "a.ipynb" })).toEqual({
      kind: "json",
      note: 'unknown kind "notebook", shown as json',
    });
    expect(resolveKind({ kind: "plot3d", path: "fig.png" })).toEqual({
      kind: "image",
      note: 'unknown kind "plot3d", shown as image (file extension)',
    });
    expect(resolveKind({ kind: "weird", path: "out.bin" })).toEqual({
      kind: "text",
      note: 'unknown kind "weird", shown as text',
    });
    expect(resolveKind({ path: "results.csv" })).toEqual({ kind: "table", note: null });
    expect(resolveKind({ path: "episodes/trial/video.MP4" })).toEqual({
      kind: "video",
      note: null,
    });
    expect(extraFields({ a: 1, files: [], newField: { x: 1 } }, ["a", "files"])).toEqual([
      ["newField", { x: 1 }],
    ]);
    expect(showValue({ x: 1 })).toBe('{"x":1}');
    expect(showValue(null)).toBe("null");
  });
});

describe("folders", () => {
  it("builds the tree with parents and totals over subfolders", () => {
    const at = "2026-10-05T00:00:00Z";
    const t = folderTree([
      { path: "rcb/noskills", runs: 4, jobs: 1, active: 1, sizeBytes: 100, updatedAt: at },
      { path: "rcb/skills", runs: 2, jobs: 1, active: 0, sizeBytes: 50, updatedAt: at },
      { path: "rcb-v2", runs: 1, jobs: 0, active: 0, sizeBytes: 5, updatedAt: at },
    ]);
    expect(t.map((n) => [n.path, n.depth, n.runs, n.sizeBytes])).toEqual([
      ["rcb", 0, 6, 150],
      ["rcb/noskills", 1, 4, 100],
      ["rcb/skills", 1, 2, 50],
      ["rcb-v2", 0, 1, 5],
    ]);
    expect(t[0]?.active).toBe(1);
  });

  it("validates folder paths like the daemon", () => {
    expect(folderError("")).toBeNull();
    expect(folderError("rcb/noskills")).toBeNull();
    expect(folderError("rcb/")).not.toBeNull();
    expect(folderError("../x")).not.toBeNull();
  });
});
