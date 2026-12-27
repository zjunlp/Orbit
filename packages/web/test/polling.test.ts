import { afterEach, expect, it, vi } from "vitest";
import { type PollOptions, visiblePolling } from "../src/lib/polling.ts";
import { evaluationPollMs, evaluationProgress } from "../src/pages/bench/evaluation-detail.ts";
import { conversationJob } from "./fixtures/conversation.ts";

class Visibility extends EventTarget {
  visibilityState: DocumentVisibilityState = "visible";
  set(state: DocumentVisibilityState) {
    this.visibilityState = state;
    this.dispatchEvent(new Event("visibilitychange"));
  }
}
afterEach(() => vi.useRealTimers());

it("separates rescores from cancellation and advances the report generation on completion", () => {
  const detail = conversationJob();
  const trial = detail.trials[0];
  if (!trial?.outcome) throw new Error("Missing scored trial");
  const { outcome, endedAt, verifyRunId } = trial;
  const scoring = { outcome, endedAt, verifyRunId };
  detail.job.state = "cancelled";
  expect(evaluationProgress(detail)).toMatchObject({ active: 0, generation: 2, busy: false });
  trial.state = "verifying";
  trial.history = [scoring];
  expect(evaluationProgress(detail)).toMatchObject({
    counts: { pending: 0, solving: 0, verifying: 1, done: 1 },
    generation: -1,
    active: 1,
    stopping: false,
    busy: true,
  });
  trial.history = [{ ...scoring, automaticRetry: true }];
  expect(evaluationProgress(detail).stopping).toBe(true);
  trial.state = "done";
  trial.priorAttempts = [{ outcome, verifyRunId, solveRunId: null, history: [] }];
  expect(evaluationProgress(detail)).toMatchObject({ active: 0, generation: 4, stopping: false });
  // Consolidating a new solve archives its predecessor's verification retries.
  trial.priorAttempts.push({
    outcome,
    verifyRunId,
    solveRunId: trial.solveRunId,
    history: trial.history,
  });
  trial.history = [];
  trial.solveRunId = "new-solve";
  expect(evaluationProgress(detail).generation).toBe(5);
  detail.job.reportDue = { reason: "rescore" };
  expect(evaluationProgress(detail)).toMatchObject({ active: 0, generation: -1, busy: true });
});

it("detects cleanup repairs without a new attempt or an observed publication delay", () => {
  const detail = conversationJob();
  const first = detail.trials[0]?.outcome;
  const second = detail.trials[1]?.outcome;
  if (!first || !second) throw new Error("Missing scored trials");
  const generation = () => evaluationProgress(detail).generation;
  const clean = generation();
  first.cleanup = "pending";
  const pending = generation();
  expect(pending).not.toBe(clean);
  first.cleanup = "failed";
  const failed = generation();
  expect(failed).not.toBe(pending);
  expect(failed).not.toBe(clean);
  expect(evaluationProgress(structuredClone(detail)).generation).toBe(failed);
  first.cleanup = "done";
  second.cleanup = "failed";
  expect(generation()).not.toBe(failed);
  second.cleanup = "done";
  expect(generation()).toBe(clean);
});

it("slows settled evaluation reads, including fixed report evidence, and detects rechecks", () => {
  const detail = conversationJob();
  const intervals = () => {
    const progress = evaluationProgress(detail);
    return [evaluationPollMs(progress, false), evaluationPollMs(progress, true)];
  };
  expect(intervals()).toEqual([30_000, 60_000]);
  detail.job.state = "running";
  expect(intervals()).toEqual([5_000, 15_000]);
  detail.job.state = "done";
  detail.job.reportDue = { reason: "rescore" };
  expect(intervals()).toEqual([5_000, 15_000]);
  delete detail.job.reportDue;
  const trial = detail.trials.at(-1);
  if (!trial) throw new Error("Missing trial");
  trial.state = "solving";
  expect(intervals()).toEqual([5_000, 15_000]);
  trial.state = "done";
  expect(intervals()).toEqual([30_000, 60_000]);
});

it("pauses scheduled polling while hidden and refreshes once on return", () => {
  vi.useFakeTimers();
  const document = new Visibility();
  const reload = vi.fn();
  const poll = visiblePolling(reload, () => ({ poll: true, pollMs: 1000 }), document);
  poll.settled();
  document.set("hidden");
  vi.advanceTimersByTime(60_000);
  expect(reload).not.toHaveBeenCalled();
  document.set("visible");
  expect(reload).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(5000);
  expect(reload).toHaveBeenCalledTimes(1);
  poll.settled();
  vi.advanceTimersByTime(1000);
  expect(reload).toHaveBeenCalledTimes(2);
  poll.dispose();
  document.set("hidden");
  document.set("visible");
  vi.advanceTimersByTime(10_000);
  expect(reload).toHaveBeenCalledTimes(2);
});

it("waits for a slow in-flight request and coalesces visibility changes", () => {
  vi.useFakeTimers();
  const document = new Visibility();
  const reload = vi.fn();
  const poll = visiblePolling(reload, () => ({ poll: true, pollMs: 1000 }), document);
  for (let i = 0; i < 3; i++) {
    document.set("hidden");
    document.set("visible");
  }
  expect(reload).not.toHaveBeenCalled();
  poll.settled();
  expect(reload).toHaveBeenCalledTimes(1);
  document.set("hidden");
  poll.settled();
  vi.advanceTimersByTime(10_000);
  expect(reload).toHaveBeenCalledTimes(1);
  document.set("visible");
  expect(reload).toHaveBeenCalledTimes(2);
  poll.dispose();
});

it("respects disabled polling, updated intervals and disposal before a request settles", () => {
  vi.useFakeTimers();
  const document = new Visibility();
  const reload = vi.fn();
  let options: PollOptions = { poll: false, pollMs: 1000 };
  const poll = visiblePolling(reload, () => options, document);
  poll.settled();
  document.set("hidden");
  document.set("visible");
  vi.advanceTimersByTime(5000);
  expect(reload).not.toHaveBeenCalled();
  options = { poll: true, pollMs: 2000 };
  poll.settled();
  vi.advanceTimersByTime(1999);
  expect(reload).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(reload).toHaveBeenCalledTimes(1);
  poll.dispose();
  poll.settled();
  vi.advanceTimersByTime(10_000);
  expect(reload).toHaveBeenCalledTimes(1);
});
