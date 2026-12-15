import type { AdapterTasksResponse, BenchJob, BenchmarkContent } from "../../contracts/index.ts";
import { contentDigest } from "../../lib/content-digest.ts";
import { pinInput } from "../../lib/input-pins.ts";

export type ReviewedListing = AdapterTasksResponse &
  Pick<BenchJob, "benchmarkContent" | "benchmarkContentIssue">;

/** Only adapters that enumerate the inputs can support a content assertion. */
export async function reviewContent(info: AdapterTasksResponse): Promise<ReviewedListing> {
  const { contentFiles, ...listing } = info;
  if (!contentFiles) return listing;
  try {
    const budget = { entries: 0, bytes: 0 };
    const shared = [];
    for (const file of contentFiles.shared) shared.push(await pinInput(file, budget));
    const tasks: BenchmarkContent["tasks"] = Object.create(null);
    if (contentFiles.tasks) {
      for (const { id } of listing.tasks) {
        const dir = contentFiles.tasks[id];
        if (typeof dir !== "string") throw new Error("task input path missing");
        tasks[id] = await pinInput(dir, budget);
      }
    }
    const digest = contentDigest({
      shared: shared.map((p) => p.digest),
      tasks: Object.fromEntries(Object.entries(tasks).map(([id, pin]) => [id, pin.digest])),
      descriptors: listing.tasks,
      metrics: listing.metrics,
      official: listing.official,
      identity: listing.capabilities?.identity,
      conditions: listing.capabilities?.conditions,
    });
    return { ...listing, benchmarkContent: { digest, shared, tasks } };
  } catch (e) {
    return { ...listing, benchmarkContentIssue: (e as Error).message };
  }
}

export function contentReview(value: Pick<BenchJob, "benchmarkContent" | "benchmarkContentIssue">) {
  if (value.benchmarkContent) return { benchmarkContentDigest: value.benchmarkContent.digest };
  return value.benchmarkContentIssue ? { benchmarkContentIssue: value.benchmarkContentIssue } : {};
}

export function trialInputs(job: BenchJob, ...ids: string[]) {
  const content = job.benchmarkContent;
  if (!content) return undefined;
  const pins = [...content.shared];
  for (const id of new Set(ids)) {
    const task = Object.hasOwn(content.tasks, id) ? content.tasks[id] : undefined;
    if (task) pins.push(task);
    else if (Object.keys(content.tasks).length) throw new Error("missing frozen task input");
  }
  return pins;
}
