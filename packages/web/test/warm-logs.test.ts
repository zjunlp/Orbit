import type { WarmLog } from "@zjunlp/orbit/contracts";
import { expect, it } from "vitest";
import { canReadMoreLogs } from "../src/lib/log.ts";
import { warmLogWindowIssue } from "../src/pages/evolution/WarmStepLog.tsx";

it("requires byte-window metadata instead of presenting a legacy head-only response as latest output", () => {
  expect(warmLogWindowIssue({ text: "head only", truncated: true } as WarmLog)).toContain(
    "valid log window",
  );
  const valid = {
    text: "[redacted]",
    truncated: true,
    offset: 100,
    next: 200,
    size: 300,
    eof: false,
  };
  expect(warmLogWindowIssue(valid)).toBeNull();
  expect(canReadMoreLogs(valid)).toBe(true);
  for (const patch of [{ offset: -1 }, { next: 99 }, { next: 301 }, { size: Number.NaN }])
    expect(warmLogWindowIssue({ ...valid, ...patch })).not.toBeNull();
});

it("accepts a withheld live tail without offering a nonadvancing next window", () => {
  const withheld = { text: "", truncated: true, offset: 0, next: 0, size: 8, eof: false };
  expect(warmLogWindowIssue(withheld)).toBeNull();
  expect(canReadMoreLogs(withheld)).toBe(false);
  expect(canReadMoreLogs({ ...withheld, next: 8, eof: true })).toBe(false);
});
