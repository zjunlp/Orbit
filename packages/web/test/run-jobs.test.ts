import { BenchJobSummaryList } from "@zjunlp/orbit/contracts";
import { afterEach, assert, expect, it, vi } from "vitest";
import { api } from "../src/lib/api.ts";
import { readRunJobs } from "../src/pages/runs/job-index.ts";
import { conversationJob, conversationRun } from "./fixtures/conversation.ts";

afterEach(() => vi.restoreAllMocks());

const signal = new AbortController().signal;
const fixture = conversationJob().job;
const history = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    ...fixture,
    id: String(count - i).padStart(4, "0"),
    summary: [],
  }));
const grouped = (id: string) => {
  const run = conversationRun(`run-${id}`);
  run.spec.group = `bench-${id}`;
  return run;
};
function serve(jobs: BenchJobSummaryList["jobs"]) {
  return vi
    .spyOn(api, "benchJobSummaries")
    .mockImplementation(async ({ limit = 200, before } = {}) => {
      const start = before ? jobs.findIndex((job) => job.id === before.id) + 1 : 0;
      const page = jobs.slice(start, start + limit);
      const last = page.at(-1);
      return {
        jobs: page,
        next:
          last && start + page.length < jobs.length
            ? { id: last.id, createdAt: last.createdAt }
            : null,
      };
    });
}

it("stops at the last referenced evaluation and reuses inactive history between polls", async () => {
  const read = serve(history(2500));
  const runs = [grouped("2499"), grouped("1200")];
  const first = await readRunJobs(runs, signal, 0);
  expect([...first.groups.keys()]).toEqual(["bench-2499", "bench-1200"]);
  expect(read.mock.calls.map(([filter]) => filter?.before?.id)).toEqual([
    undefined,
    "2301",
    "1301",
  ]);
  const next = await readRunJobs(runs, signal, 0, first);
  expect(next.groups.get("bench-1200")).toBe(first.groups.get("bench-1200"));
  expect(read).toHaveBeenCalledTimes(4);
  await readRunJobs(runs, signal, 1, next);
  expect(read).toHaveBeenCalledTimes(7);
});

it("bounds polling when many active jobs are older than the head page and retains their completions", async () => {
  const jobs = history(1200).map((job) => ({ ...job, state: "running" as const }));
  const read = serve(jobs);
  const runs = jobs.map((job) => grouped(job.id));
  const first = await readRunJobs(runs, signal, 0);
  expect(read).toHaveBeenCalledTimes(2);
  const completed = jobs[200];
  assert(completed);
  read
    .mockResolvedValueOnce({
      jobs: jobs.slice(0, 200),
      next: { id: "1001", createdAt: fixture.createdAt },
    })
    .mockResolvedValueOnce({ jobs: [{ ...completed, state: "done" }], next: null });
  const next = await readRunJobs(runs, signal, 0, first);
  expect(next.groups.get("bench-1000")?.state).toBe("done");
  expect(read).toHaveBeenCalledTimes(4);
  expect(read.mock.calls[3]?.[0]).toMatchObject({ before: { id: "1001" }, limit: 50 });
});

it("checks a newly completed retry in cold history without walking the other pages", async () => {
  const read = serve(history(2500));
  const retained = grouped("0001");
  const first = await readRunJobs([retained], signal, 0);
  expect(read).toHaveBeenCalledTimes(4);
  const retry = { ...retained, id: "new-retry" };
  const current = await readRunJobs([retry, retained], signal, 0, first);
  expect(read.mock.calls.at(-1)?.[0]).toMatchObject({ before: { id: "0002" }, limit: 50 });
  await readRunJobs([retry, retained], signal, 0, current);
  expect(read).toHaveBeenCalledTimes(7);
});

it("refreshes a retained summary until a pending report is written", async () => {
  const { jobs } = BenchJobSummaryList.parse({ jobs: history(201) });
  const oldest = jobs.at(-1);
  assert(oldest);
  jobs[200] = { ...oldest, reportDue: { reason: "rescore" } };
  const read = serve(jobs);
  const runs = [grouped(oldest.id)];
  const first = await readRunJobs(runs, signal, 0);
  expect(first.groups.get("bench-0001")?.reportDue?.reason).toBe("rescore");
  jobs[200] = oldest;
  const next = await readRunJobs(runs, signal, 0, first);
  expect(next.groups.get("bench-0001")).toBe(oldest);
  expect(read).toHaveBeenCalledTimes(4);
  await readRunJobs(runs, signal, 0, next);
  expect(read).toHaveBeenCalledTimes(5);
});

it("does not page through unrelated history or loop on an incompatible cursor", async () => {
  const read = serve(history(201));
  await readRunJobs([conversationRun("standalone")], signal, 0);
  expect(read).not.toHaveBeenCalled();
  await readRunJobs([grouped("0201")], signal, 0);
  expect(read).toHaveBeenCalledTimes(1);
  read.mockResolvedValue({ jobs: history(200) });
  await expect(readRunJobs([grouped("legacy")], signal, 0)).rejects.toThrow("older evaluations");
  read.mockResolvedValue({ jobs: [], next: { id: "same", createdAt: fixture.createdAt } });
  await expect(readRunJobs([grouped("legacy")], signal, 0)).rejects.toThrow("advance");
  expect(read).toHaveBeenCalledTimes(4);
});
