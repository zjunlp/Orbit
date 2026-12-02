import { execFileSync } from "node:child_process";
import type { WarmStep } from "@zjunlp/orbit/contracts";
import { expect, it, vi } from "vitest";
import {
  currentWarmDraft,
  persistWarmCompletion,
  warmCommandDraft,
} from "../src/pages/evolution/Environments.tsx";

vi.mock("../src/lib/router.ts", () => ({ onLinkClick: vi.fn() }));

it("retires an accepted request after unmount and resumes a remounted draft with its new ID", () => {
  const key = "orbit:warm:command:environment";
  const draft = {
    name: "candidate",
    command: "echo next",
    resetWorkspace: false,
    timeoutMin: 10,
    requestId: "submitted",
  };
  const values = new Map([[key, JSON.stringify(draft)]]);
  const storage = {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => {
      values.set(name, value);
    },
  };
  expect(persistWarmCompletion(key, "submitted", "next-request", storage)).toBe(true);
  expect(currentWarmDraft(key, draft, storage)).toEqual({ ...draft, requestId: "next-request" });
  expect(persistWarmCompletion(key, "submitted", "stale-response", storage)).toBe(false);
  expect(currentWarmDraft(key, draft, storage).requestId).toBe("next-request");
});

it("keeps a newer draft when an older request completes and preserves IDs after failed requests", () => {
  const key = "orbit:warm:command:environment";
  const draft = {
    name: "candidate",
    command: "echo next",
    resetWorkspace: false,
    timeoutMin: 10,
    requestId: "submitted",
  };
  const newer = { ...draft, command: "echo newer", requestId: "newer" };
  let saved = JSON.stringify(newer);
  const storage = {
    getItem: () => saved,
    setItem: (_key: string, value: string) => {
      saved = value;
    },
  };
  expect(persistWarmCompletion(key, "submitted", "next-request", storage)).toBe(false);
  expect(JSON.parse(saved)).toEqual(newer);
  expect(currentWarmDraft(key, draft, storage)).toEqual(draft);
  expect(currentWarmDraft(key, newer, storage)).toEqual(newer);
  saved = JSON.stringify(draft);
  expect(currentWarmDraft(key, draft, storage).requestId).toBe("submitted");
});

const previous = {
  name: "Unsubmitted candidate",
  command: "echo original",
  resetWorkspace: false,
  timeoutMin: 10,
  requestId: "original-request",
};
function historical(command: string[]): WarmStep {
  return {
    name: "Timed-out candidate",
    requestId: "history-request",
    command,
    resetWorkspace: true,
    timeoutMin: 0.02,
    index: 1,
    state: "failed",
    submittedAt: "2026-12-02T00:00:00Z",
    startedAt: "2026-12-02T00:00:00Z",
    endedAt: "2026-12-02T00:00:02Z",
    exitCode: 124,
    reason: "step timeout",
    output: "warm/0001",
  };
}

it("loads editable shell text into a new request and preserves one recoverable prior draft", () => {
  const text = 'printf "candidate\\n"\nprintf "%s" "$ORBIT_OUTPUT"';
  const step = historical(["/bin/sh", "-c", text]);
  const draft = warmCommandDraft(step, previous);
  expect(draft).toMatchObject({
    name: step.name,
    command: text,
    resetWorkspace: true,
    timeoutMin: 0.02,
    previous,
  });
  expect(draft.requestId).not.toBe(step.requestId);
  expect(draft.requestId).not.toBe(previous.requestId);
  const next = warmCommandDraft(step, draft);
  expect(next.requestId).not.toBe(draft.requestId);
  expect(next.previous?.requestId).toBe(draft.requestId);
  expect(next.previous).not.toHaveProperty("previous");
});

it.each(["/bin/sh", "/bin/bash"])(
  "round-trips CLI argument boundaries through %s without expanding literal shell characters",
  (shell) => {
    const args = [
      "",
      "two words",
      "one'two",
      "$HOME",
      "$(printf WRONG)",
      "{one,two}",
      "*",
      "a\nb",
      "中文",
    ];
    const step = historical([
      process.execPath,
      "-e",
      "process.stdout.write(JSON.stringify(process.argv.slice(1)))",
      "--",
      ...args,
    ]);
    const draft = warmCommandDraft(step, previous);
    expect(JSON.parse(execFileSync(shell, ["-c", draft.command], { encoding: "utf8" }))).toEqual(
      args,
    );
  },
);

it("retires the restored draft only with its matching accepted request", () => {
  const key = "orbit:warm:command:reuse";
  const draft = warmCommandDraft(historical(["true"]), previous);
  let saved = JSON.stringify(draft);
  const storage = {
    getItem: () => saved,
    setItem: (_key: string, value: string) => {
      saved = value;
    },
  };
  expect(persistWarmCompletion(key, "older-request", "next-request", storage)).toBe(false);
  expect(JSON.parse(saved).previous).toEqual(previous);
  expect(persistWarmCompletion(key, draft.requestId, "next-request", storage)).toBe(true);
  expect(JSON.parse(saved)).not.toHaveProperty("previous");
  expect(currentWarmDraft(key, draft, storage).requestId).toBe("next-request");
});
