import { expect, it } from "vitest";
import type { SchedulingPolicy, SchedulingWorkload } from "../src/contracts/index.ts";
import { chooseRun, expectedFinish, type Work } from "../src/resources/feedback.ts";

function work(id: string, ms: number, options: Partial<SchedulingWorkload> = {}): Work {
  return { id, ms, fit: 0, hint: { chain: id, batch: "1", solveMs: ms, ...options } };
}

const successor = (gapMs: number, probability = 1, workMs = 1) => ({
  next: { gapMs, probability, workMs },
});

function pick(ready: Work[], policy: SchedulingPolicy = "lookahead") {
  return chooseRun(policy, ready, [], [], 1, new Map());
}

it("prices the chance of a successor against delaying another chain", () => {
  const queue = (p: number) => [
    work("terminal", 5),
    work("conditional", 10, successor(40, p)),
    work("certain", 1, successor(30)),
  ];
  const choice = pick(queue(0.1));
  expect(choice.id).toBe("certain");
  expect(choice.choices["feedback-first"]).toBe("conditional");
  expect(choice.projections).toEqual([
    { id: "certain", barrierMs: 1, finishMs: expect.closeTo(34) },
    { id: "conditional", barrierMs: 10, finishMs: expect.closeTo(42.9) },
    { id: "terminal", barrierMs: 5, finishMs: expect.closeTo(47.9) },
  ]);
  expect(pick(queue(1)).id).toBe("conditional");
});

it("integrates independent arrivals over uneven lane releases and shares future work", () => {
  const lanes = [2, 6];
  const first = { at: 4, workMs: 8, probability: 1 };
  const second = { at: 8, workMs: 6, probability: 1 };
  expect(expectedFinish(lanes, [])).toBe(6);
  expect(expectedFinish(lanes, [first])).toBe(9);
  expect(expectedFinish(lanes, [second])).toBe(11);
  expect(expectedFinish(lanes, [second, first])).toBe(12);
  expect(expectedFinish(lanes, [{ ...first, probability: 0 }, second])).toBe(11);
  const uncertain = [first, second].map((x) => ({ ...x, probability: 0.5 }));
  expect(expectedFinish(lanes, uncertain)).toBe((6 + 9 + 11 + 12) / 4);
});

it("releases one successor after the last sibling, including the active straggler", () => {
  const batch = { chain: "a", ...successor(10, 1, 4) };
  const ready = [work("short", 2, batch), work("long", 5, batch), work("other", 4)];
  const choice = chooseRun("lookahead", ready, [work("active", 20, batch)], [], 1, new Map());
  expect(choice).toMatchObject({ feasibleChains: 2, feasibleRuns: 3, slots: 2 });
  expect(choice.projections).toHaveLength(2);
  expect(choice.projections).toContainEqual({ id: "long", barrierMs: 20, finishMs: 32 });
  expect(choice.choices["sjf-cp"]).toBe("other");
  expect(ready.map((x) => x.id)).toEqual(["short", "long", "other"]);
});

it("includes blocked work in the barrier but never chooses it to run", () => {
  const ready = [work("a", 1), work("b", 2)];
  const pending = [work("blocked", 9, { chain: "a" })];
  const choice = chooseRun("sjf-cp", ready, [], pending, 1, new Map());
  expect(pick(ready, "sjf-cp").id).toBe("a");
  expect(choice.id).toBe("b");
  expect(choice.feasibleRuns).toBe(2);
  expect(choice.projections).toContainEqual({ id: "a", barrierMs: 12, finishMs: 12 });
  expect(Object.values(choice.choices)).not.toContain("blocked");
});

it("compares the same legal choices under rotation, size, fit and feedback heuristics", () => {
  const ready = [
    work("oldest", 7),
    work("gap", 3, successor(30)),
    { ...work("packed", 5), fit: 0.9 },
    work("demand", 6, successor(1, 1, 50)),
    work("small", 2),
    work("new", 4),
  ];
  const last = new Map([
    ["oldest", 2],
    ["gap", 1],
    ["packed", 3],
    ["demand", 4],
    ["small", 5],
  ]);
  const choice = chooseRun("chain-rr", ready, [], [], 1, last);
  expect(choice.id).toBe("new");
  expect(choice.choices).toMatchObject({
    fifo: "oldest",
    "chain-rr": "new",
    "sjf-cp": "small",
    "ready-best-fit": "packed",
    "gap-only": "gap",
    "feedback-first": "demand",
    "no-feedback": "small",
    lookahead: "demand",
  });
  const masked = ready.map((x) => work(x.id, x.ms));
  expect(pick(ready, "no-feedback").id).toBe(pick(masked, "no-feedback").id);
  expect(pick(masked).id).toBe(pick(ready, "no-feedback").id);
});

it("limits the number of uncertain batches, then falls back to feedback-first", () => {
  const ready = Array.from({ length: 9 }, (_, i) => work(String(i), 1, successor(i, 0.5)));
  expect(pick(ready.slice(0, 8)).projections).toHaveLength(8);
  const choice = pick(ready);
  expect(choice).toMatchObject({ fallback: "budget", projections: [], id: "8" });
  expect(choice.id).toBe(choice.choices["feedback-first"]);
});

it("refuses inconsistent forecasts for one batch and retains FIFO", () => {
  const choice = pick([
    work("oldest", 4),
    work("first", 2, { chain: "b", ...successor(30) }),
    work("second", 2, { chain: "b", ...successor(30, 0.5) }),
  ]);
  expect(choice).toMatchObject({ id: "oldest", fallback: "inconsistent", projections: [] });
});
