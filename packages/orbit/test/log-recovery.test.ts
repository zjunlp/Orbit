// Real temporary files and log reader; no Docker or transport doubles.
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Redactor } from "../src/lib/redact.ts";
import { readLog } from "../src/records/index.ts";

const homes: string[] = [];
function fixture(text: string) {
  const home = mkdtempSync(join(tmpdir(), "orbit-log-recovery-"));
  homes.push(home);
  const file = join(home, "log.txt");
  writeFileSync(file, text);
  return file;
}
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

it("keeps an append cursor stable while returning a source revision", async () => {
  const file = fixture("before\n");
  const first = await readLog(file, 0, 1024, false);
  expect(first.revision).toMatch(/^[a-f0-9]{64}$/);
  appendFileSync(file, "after\n");
  const next = await readLog(file, first.next, 1024, false, undefined, {
    expectedRevision: first.revision,
  });
  expect(next).toMatchObject({ text: "after\n", revision: first.revision, reset: false });
});

it("restarts after atomic replacement even when length is unchanged", async () => {
  const file = fixture("old one\nold two\n");
  const first = await readLog(file, 0, 8, false);
  writeFileSync(`${file}.new`, "new one\nnew two\n");
  renameSync(`${file}.new`, file);
  const next = await readLog(file, first.next, 1024, true, undefined, {
    expectedRevision: first.revision,
  });
  expect(next).toMatchObject({ text: "new one\nnew two\n", offset: 0, reset: true, eof: true });
  expect(next.revision).not.toBe(first.revision);
});

it("uses a recovery generation for in-place rewrites that grow past the old cursor", async () => {
  const file = fixture("old prefix\nold end\n");
  const first = await readLog(file, 0, 1024, false, undefined, { generation: 1 });
  writeFileSync(file, "new prefix\nnew middle\nnew end\n");
  const next = await readLog(file, first.next, 1024, false, undefined, {
    generation: 2,
    expectedRevision: first.revision,
  });
  expect(next).toMatchObject({ text: "new prefix\nnew middle\nnew end\n", offset: 0, reset: true });
});

it("restarts a cursor beyond a shortened or emptied log instead of discarding its new prefix", async () => {
  const file = fixture("long old content\n");
  const first = await readLog(file, 0, 1024, false);
  writeFileSync(file, "new\n");
  const next = await readLog(file, first.next, 1024, false, undefined, {
    expectedRevision: first.revision,
  });
  expect(next).toMatchObject({ text: "new\n", offset: 0, reset: true, next: 4 });
  writeFileSync(file, "");
  expect(
    await readLog(file, next.next, 1024, false, undefined, { expectedRevision: next.revision }),
  ).toMatchObject({ text: "", next: 0, reset: true, eof: false });
});

it("keeps UTF-8 and secret redaction valid while restarting a source", async () => {
  const file = fixture("old content\n");
  const first = await readLog(file, 0, 1024, false);
  const secret = "fixture-secret-token";
  writeFileSync(`${file}.new`, `中文 ${secret}\n`);
  renameSync(`${file}.new`, file);
  const next = await readLog(file, first.next, 1024, true, new Redactor([secret]), {
    expectedRevision: first.revision,
  });
  expect(next).toMatchObject({ text: "中文 [redacted]\n", offset: 0, reset: true, eof: true });
  expect(next.text).not.toContain(secret);
});

it("treats only a missing source as empty and observes a later creation", async () => {
  const file = fixture("unused");
  rmSync(file);
  const missing = await readLog(file, 0, 1024, false);
  writeFileSync(file, "created\n");
  expect(
    await readLog(file, 0, 1024, false, undefined, { expectedRevision: missing.revision }),
  ).toMatchObject({ text: "created\n", reset: true });
  rmSync(file);
  mkdirSync(file);
  await expect(readLog(file, 0, 1024, false)).rejects.toThrow();
});
