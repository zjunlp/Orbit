import type { BenchJobSummaryList, Run } from "../../lib/api.ts";

export type Job = BenchJobSummaryList["jobs"][number];
export const MAX_COMPARE_RUNS = 40;

// A whole evaluation may exceed the HTTP request-line limit. Keep its IDs in the fragment.
export function selectionHash(ids: Iterable<string>) {
  const joined = [...ids].map(encodeURIComponent).join(",");
  return joined ? `sel=${joined}` : "";
}

export function runListHash(
  ids: Iterable<string>,
  groups: ReadonlyMap<string, boolean>,
  focus?: string,
) {
  const params = new URLSearchParams();
  for (const [name, open] of groups) params.append(open ? "open" : "closed", name);
  if (focus) params.set("focus", focus);
  return [selectionHash(ids), params.toString()].filter(Boolean).join("&");
}

export function runListState(hash = "") {
  // Split before decoding so %2C inside a Run ID stays part of that ID.
  const params = new URLSearchParams(
    hash.replace(/(^|&)sel=[^&]*/g, (list) => list.replaceAll(",", "&sel=")),
  );
  const groups = new Map<string, boolean>();
  for (const [key, name] of params) {
    if (key === "open" || key === "closed") groups.set(name, key === "open");
  }
  const requested = params.getAll("sel").filter(Boolean);
  return { requested, groups, focus: params.get("focus") ?? undefined };
}

export const KINDS = ["all", "experiments", "bench"] as const;
export type Kind = (typeof KINDS)[number];
export const KIND_LABEL: Record<Kind, string> = {
  all: "All",
  experiments: "Standalone",
  bench: "Evaluations",
};

export type Entry =
  | { kind: "group"; name: string; runs: Run[]; key: string }
  | { kind: "run"; run: Run; inGroup: boolean; key: string };

function runText(r: Run): string {
  return [
    r.id,
    r.spec.name,
    r.spec.group,
    r.spec.command.join(" "),
    r.spec.image,
    r.reason,
    r.note,
    r.code?.branch,
    r.code?.commit?.slice(0, 12),
    ...Object.entries(r.spec.params).map(([k, v]) => `${k}=${v}`),
    ...Object.entries(r.spec.tags).map(([k, v]) => `${k}=${v}`),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

export function matches(r: Run, terms: string[], text: WeakMap<Run, string>): boolean {
  let hay = text.get(r);
  if (hay === undefined) {
    hay = runText(r);
    text.set(r, hay);
  }
  return terms.every((t) => hay.includes(t));
}

export function matchesJob(job: Job | undefined, terms: string[]): boolean {
  if (!job || !terms.length) return false;
  const hay = [job.id, job.spec.name, job.spec.benchmark, ...job.spec.methods.map((m) => m.name)]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return terms.every((t) => hay.includes(t));
}
