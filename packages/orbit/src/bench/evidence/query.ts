// Report-pinned evidence queries: one page of selected samples with their scores and the evidence
// each one's adopted Runs recorded. Listing reads records only; files are opened for inline content
// and where a status cannot be known otherwise.
import {
  type AgentTrajectoryEvidence,
  type Artifacts,
  type ArtifactsEvidence,
  type AtifTrajectory,
  type BenchReport,
  type EnvironmentByKind,
  type EnvironmentKind,
  type EnvironmentTrajectoryEvidence,
  type EvidenceKind,
  type EvidencePage,
  EvidenceQuery,
  type EvidenceSample,
  type ReportEntry,
  type Review,
  type Run,
  type SolveFeedbackEvidence,
  type TrajectoryExportRequest,
  type Trial,
  type UsageEvidence,
  type VerificationEvidence,
} from "../../contracts/index.ts";
import { type AdoptedScoring, adoptedScoring } from "../../contracts/metrics.ts";
import { contentDigest } from "../../lib/content-digest.ts";
import { UserError } from "../../lib/errors.ts";
import type { Redactor } from "../../lib/redact.ts";
import { chatTrajectories } from "../../sessions/export/convert.ts";
import { deliverDocument, deliverTrajectory } from "../../sessions/export/deliver.ts";
import { TrajectoryExportError } from "../../sessions/export/security.ts";
import type { Store } from "../../store/index.ts";
import { EnvironmentFileChanged, replayKind } from "./environment.ts";
import { type ReportSample, type SampleSelection, selectSamples } from "./selection.ts";

/** Saved evidence as the daemon reads it for local and worker Runs. */
export interface EvidenceReader {
  trajectory(run: Run, digest?: string): Promise<AtifTrajectory | null>;
  feedback(run: Run, path: string, signal?: AbortSignal): Promise<{ data: Buffer; digest: string }>;
  artifacts(run: Run): Promise<Artifacts>;
  environment<K extends EnvironmentKind>(
    run: Run,
    path: string,
    kind: K,
    session: Run,
    options?: { digest?: string | null; fileDigest?: string; signal?: AbortSignal },
  ): Promise<EnvironmentByKind[K]>;
  redactor(run?: Run): Redactor;
}

/** Inline content per page; the page ends after the sample that passes it. */
const CONTENT_BUDGET = 32 * 1024 * 1024;
const CONTENT_LIMIT = 100;

/** What a cursor must match: everything that decides the selection and what each sample carries. */
function selectionDigest(q: EvidenceQuery): string {
  const { job: _job, reportRevision: _revision, cursor: _cursor, limit: _limit, ...rest } = q;
  return contentDigest(rest);
}

interface Cursor {
  v: 1;
  job: string;
  revision: number;
  selection: string;
  position: number;
}
const encodeCursor = (c: Cursor) => Buffer.from(JSON.stringify(c)).toString("base64url");
function decodeCursor(text: string): Cursor {
  try {
    const c = JSON.parse(Buffer.from(text, "base64url").toString("utf8")) as Cursor;
    if (c.v === 1 && Number.isInteger(c.position) && c.position >= 0) return c;
  } catch {}
  throw new UserError("invalid evidence cursor");
}

/** A continuation retains only immutable report rows, never live Run state, files or readers. */
export type EvidencePages = Map<
  string,
  {
    report: BenchReport;
    selection: SampleSelection;
    scope: Set<string>;
    offset: number;
  }
>;

export async function queryEvidence(
  store: Store,
  report: BenchReport,
  q: EvidenceQuery,
  reader: EvidenceReader,
  signal?: AbortSignal,
  pages?: EvidencePages,
): Promise<EvidencePage> {
  const digest = selectionDigest(q);
  let start = 0;
  if (q.cursor) {
    const cursor = decodeCursor(q.cursor);
    if (
      cursor.job !== report.jobId ||
      cursor.revision !== report.revision ||
      cursor.selection !== digest
    )
      throw new UserError(
        "the cursor belongs to another report revision or selection; start again without it",
      );
    start = cursor.position;
  }
  const page = q.cursor ? pages?.get(q.cursor) : undefined;
  const previous = page?.report === report ? page : undefined;
  const selection = previous?.selection ?? selectSamples(report, q);
  const scope = previous?.scope ?? new Set(selection.samples.map((s) => s.entry.trial));
  const ctx = new Context(store, report, q, reader, scope, signal);
  const limit = q.content ? Math.min(q.limit, CONTENT_LIMIT) : q.limit;
  const samples: EvidenceSample[] = [];
  let bytes = 0;
  let offset = previous?.offset ?? 0;
  let nextCursor: string | null = null;
  for (; offset < selection.samples.length; offset++) {
    const sample = selection.samples[offset] as ReportSample;
    if (sample.position < start) continue;
    if (samples.length >= limit || bytes > CONTENT_BUDGET) {
      nextCursor = encodeCursor({
        v: 1,
        job: report.jobId,
        revision: report.revision,
        selection: digest,
        position: sample.position,
      });
      break;
    }
    signal?.throwIfAborted();
    const row = await ctx.describe(sample);
    if (q.content) bytes += Buffer.byteLength(JSON.stringify(row.evidence));
    samples.push(row);
  }
  if (pages) {
    if (q.cursor) pages.delete(q.cursor);
    if (nextCursor) {
      // Eviction and restart are harmless: a cursor can always resume by absolute position.
      if (pages.size >= 4) pages.delete(pages.keys().next().value as string);
      pages.set(nextCursor, { report, selection, scope, offset });
    }
  }
  return {
    job: report.jobId,
    reportRevision: report.revision,
    metric: report.metric,
    ...(report.deliverable !== undefined ? { deliverable: report.deliverable } : {}),
    counts: {
      planned: selection.planned,
      matched: selection.samples.length,
      excluded: selection.excluded,
    },
    samples,
    nextCursor,
  };
}

/**
 * `samples.jsonl` rows of an export: the same selection and per-sample evidence as a query over the
 * same reports, with environment traces inline. Agent trajectories are exported as files instead.
 */
export async function exportSamples(
  store: Store,
  reports: { report: BenchReport; trials?: string[] }[],
  request: TrajectoryExportRequest,
  reader: EvidenceReader,
  signal?: AbortSignal,
): Promise<EvidenceSample[]> {
  const include = request.include.filter(
    (kind): kind is Exclude<EvidenceKind, "agent_trajectory"> =>
      kind !== "scores" && kind !== "agent_trajectory",
  );
  const rows: EvidenceSample[] = [];
  for (const { report, trials } of reports) {
    const pages: EvidencePages = new Map();
    let cursor: string | undefined;
    do {
      const page = await queryEvidence(
        store,
        report,
        EvidenceQuery.parse({
          job: report.jobId,
          methods: request.methods,
          tasks: request.tasks,
          trials: trials ?? [],
          validOnly: request.validOnly,
          outcome: request.outcome,
          include,
          content: include.includes("environment_trajectory") || include.includes("solve_feedback"),
          reasoning: request.reasoning,
          sensitiveText: request.sensitiveText,
          limit: 1000,
          cursor,
        }),
        reader,
        signal,
        pages,
      );
      rows.push(...page.samples);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  }
  return rows;
}

class Context {
  private readonly store: Store;
  private readonly report: BenchReport;
  private readonly q: EvidenceQuery;
  private readonly reader: EvidenceReader;
  private readonly signal: AbortSignal | undefined;
  /** Trials of the whole selection (every page), which shared Runs must stay within. */
  private readonly scope: Set<string>;
  private readonly runs = new Map<string, Run | null>();
  private readonly owners = new Map<string, Trial[]>();
  private readonly loaded = new Map<string, Promise<AtifTrajectory | null>>();
  private readonly listings = new Map<string, Promise<Artifacts>>();
  constructor(
    store: Store,
    report: BenchReport,
    q: EvidenceQuery,
    reader: EvidenceReader,
    scope: Set<string>,
    signal?: AbortSignal,
  ) {
    this.store = store;
    this.report = report;
    this.q = q;
    this.reader = reader;
    this.signal = signal;
    this.scope = scope;
  }

  private run(id: string | null): Run | null {
    if (!id) return null;
    if (!this.runs.has(id)) this.runs.set(id, this.store.getRun(id));
    return this.runs.get(id) ?? null;
  }

  /** Other samples' evidence lives in this Run, so its contents are not cut along task metadata. */
  private ownersOf(id: string): { shared: boolean; outside: boolean } {
    let owners = this.owners.get(id);
    if (!owners) {
      owners = this.store.trialsByRun(id);
      this.owners.set(id, owners);
    }
    return {
      shared: owners.length > 1,
      outside: owners.some((t) => !this.scope.has(t.id)),
    };
  }

  private load(run: Run, digest: string | undefined) {
    const key = `${run.id}\0${digest ?? ""}`;
    let value = this.loaded.get(key);
    if (!value) {
      value = this.reader.trajectory(run, digest);
      this.loaded.set(key, value);
    }
    return value;
  }

  async describe(s: ReportSample): Promise<EvidenceSample> {
    const e = s.entry;
    const row: EvidenceSample = {
      position: s.position,
      method: s.method,
      trial: e.trial,
      task: e.task,
      sample: e.sample,
      ...(e.sampleRef !== undefined ? { sampleRef: e.sampleRef } : { seed: e.seed }),
      ...(e.batch ? { batch: { id: e.batch.id, index: e.batch.index, size: e.batch.size } } : {}),
      evaluation: e.evaluation,
      ...(e.failure ? { failure: e.failure } : {}),
      value: e.value,
      verdict: e.verdict ?? null,
      outcome: s.class === "pass" || s.class === "fail" ? s.class : null,
      ...(s.class === "pass" || s.class === "fail" ? {} : { unclassified: s.class }),
      ...(e.attempt !== undefined ? { attempt: e.attempt } : {}),
      ...(e.scoring !== undefined ? { scoring: e.scoring } : {}),
      ...(e.cleanup !== undefined ? { cleanup: e.cleanup } : {}),
      solveRunId: e.solveRunId,
      verifyRunId: e.verifyRunId,
      evidence: {},
    };
    for (const kind of new Set(this.q.include)) {
      this.signal?.throwIfAborted();
      if (kind === "agent_trajectory") row.evidence[kind] = await this.agent(s);
      else if (kind === "environment_trajectory") row.evidence[kind] = await this.environment(s);
      else if (kind === "solve_feedback") row.evidence[kind] = await this.feedback(e);
      else if (kind === "artifacts") row.evidence[kind] = await this.artifacts(e);
      else if (kind === "verification") row.evidence[kind] = this.verification(e);
      else row.evidence[kind] = this.usage(s);
    }
    return row;
  }

  private trajectoryErrors(run: Run): string | undefined {
    return this.store
      .events(run.id)
      .filter((event) => event.kind === "trajectory_error")
      .at(-1)?.message;
  }

  private async agent(s: ReportSample): Promise<AgentTrajectoryEvidence> {
    const e = s.entry;
    const run = this.run(e.solveRunId);
    const pin = e.trajectory;
    const base = { run: e.solveRunId, pinned: pin !== undefined, shared: false };
    if (!e.solveRunId) return { ...base, status: "missing", reason: "no solve Run" };
    if (!run) return { ...base, status: "unavailable", reason: "the solve Run record is gone" };
    const owners = this.ownersOf(run.id);
    base.shared = owners.shared;
    if (owners.outside)
      return {
        ...base,
        status: "out_of_scope",
        reason: "the Run's session also holds samples outside this selection",
      };
    const summary = run.trajectory;
    if (pin === null || (pin === undefined && !summary)) {
      const format = run.transcript?.source?.format;
      if (
        !run.spec.trajectory &&
        run.transcript &&
        (!format || format === "none" || format === "jsonl")
      )
        return {
          ...base,
          status: "unsupported",
          reason: `${run.transcript.agent} has no supported session parser`,
        };
      const error = this.trajectoryErrors(run);
      return error
        ? { ...base, status: "unconvertible", reason: error }
        : { ...base, status: "missing", reason: "no Agent trajectory was saved" };
    }
    const digest = pin ?? summary?.digest;
    // The pinned version is no longer current: only its retained file can stand for it.
    const current = pin === undefined || summary?.digest === pin;
    let source: AtifTrajectory | null | undefined;
    if (this.q.content || !current) {
      source = await this.load(run, pin ?? undefined).catch(() => null);
      if (!source)
        return {
          ...base,
          ...(digest ? { digest } : {}),
          status: current ? "unavailable" : "changed",
          reason: current
            ? "the saved trajectory cannot be read"
            : "the trajectory was replaced and the pinned version is gone",
        };
    }
    const meta = source?.extra?.orbit ?? (current ? summary : undefined);
    const completeness = meta?.completeness;
    const item: AgentTrajectoryEvidence = {
      ...base,
      status: completeness === "truncated" ? "truncated" : "available",
      ...(digest ? { digest } : {}),
      steps: source ? source.steps.length : (summary?.steps ?? 0),
      ...(completeness ? { completeness } : {}),
    };
    if (!this.q.content || !source) return item;
    const redactions: string[] = [];
    try {
      const delivered = deliverTrajectory(
        source,
        this.q,
        this.reader.redactor(run),
        `samples[${s.position}].agent_trajectory`,
        redactions,
      );
      item.content = this.q.format === "atif" ? delivered : chatTrajectories(delivered, run.id, "");
      if (this.q.sensitiveText === "redact") item.redactions = redactions.length;
      return item;
    } catch (error) {
      if (!(error instanceof TrajectoryExportError)) throw error;
      return { ...base, status: "withheld", reason: error.message };
    }
  }

  /** The public review the revision froze, or why it can no longer be attributed to it. */
  private readonly scorings = new Map<string, AdoptedScoring | undefined>();
  /** The attempt and scoring the entry adopted, located by D3's positions (Run IDs if older). */
  private scoring(e: ReportEntry): AdoptedScoring | undefined {
    if (!this.scorings.has(e.trial)) {
      const trial = this.store.getTrial(e.trial);
      this.scorings.set(e.trial, trial ? adoptedScoring(trial, e) : undefined);
    }
    return this.scorings.get(e.trial);
  }

  /** The public review the revision froze, or why it can no longer be attributed to it. */
  private review(e: ReportEntry): { review: Review | null; changed?: boolean; reason?: string } {
    const adopted = this.scoring(e)?.outcome;
    if (!adopted)
      return { review: null, reason: "the trial no longer records the adopted scoring" };
    if (e.verdict) {
      const digest = adopted.review ? contentDigest(adopted.review) : undefined;
      if (digest !== e.verdict.review)
        return { review: null, changed: true, reason: "the trial was reviewed again since" };
    }
    return { review: adopted.review };
  }

  private async environment(s: ReportSample): Promise<EnvironmentTrajectoryEvidence> {
    const e = s.entry;
    const { review, changed, reason } = this.review(e);
    if (reason) return { status: changed ? "changed" : "unavailable", files: [], reason };
    const files: EnvironmentTrajectoryEvidence["files"] = [];
    for (const [index, file] of (review?.files ?? []).entries()) {
      const kind = replayKind(file);
      if (!kind) continue;
      const id = file.phase === "verify" ? e.verifyRunId : e.solveRunId;
      const run = this.run(id);
      const digest = e.environmentDigests?.[index];
      const item = {
        label: file.label,
        phase: file.phase,
        path: file.path,
        kind,
        run: id,
        pinned: digest !== undefined,
        ...(digest ? { digest } : {}),
      };
      if (!run) {
        files.push({ ...item, status: "missing", reason: `no ${file.phase} Run` });
        continue;
      }
      if (this.ownersOf(run.id).outside) {
        files.push({
          ...item,
          status: "out_of_scope",
          reason: "the Run also holds samples outside this selection",
        });
        continue;
      }
      if (digest === null) {
        files.push({
          ...item,
          status: "missing",
          reason: "no readable environment recording at scoring",
        });
        continue;
      }
      if (!this.q.content) {
        files.push({ ...item, status: "available" });
        continue;
      }
      const session = this.run(e.solveRunId) ?? run;
      try {
        // Align with the ATIF this revision pinned; none at publication means none now either.
        const trace = await this.reader.environment(run, file.path, kind, session, {
          ...(digest && { fileDigest: digest }),
          ...(e.trajectory !== undefined ? { digest: e.trajectory } : {}),
          signal: this.signal,
        });
        const content = deliverDocument(
          trace,
          this.q,
          this.reader.redactor(run),
          `samples[${s.position}].environment_trajectory`,
          [],
        );
        files.push({
          ...item,
          status: content.completeness === "truncated" ? "truncated" : "available",
          content,
        });
      } catch (error) {
        files.push({
          ...item,
          status:
            error instanceof EnvironmentFileChanged
              ? "changed"
              : error instanceof TrajectoryExportError
                ? "withheld"
                : "unavailable",
          reason: (error as Error).message,
        });
      }
    }
    if (!files.length)
      return {
        status: "unsupported",
        files,
        reason: "the benchmark recorded no environment trajectory",
      };
    // Some files delivered and others not is reported like an incomplete source.
    const delivered = files.filter((f) => f.status === "available" || f.status === "truncated");
    const status = files.every((f) => f.status === "available")
      ? "available"
      : delivered.length
        ? "truncated"
        : (files[0]?.status ?? "unavailable");
    return { status, files };
  }

  private async feedback(e: ReportEntry): Promise<SolveFeedbackEvidence> {
    const file = this.report.revision === 0 ? this.run(e.solveRunId)?.feedback : e.feedback;
    const base = { run: e.solveRunId };
    if (file === undefined)
      return { ...base, status: "unsupported", reason: "no pinned solve feedback" };
    if (!file)
      return { ...base, status: "missing", reason: "no readable solve feedback at cleanup" };
    const run = this.run(e.solveRunId);
    if (!run) return { ...base, status: "unavailable", reason: "solve Run is no longer recorded" };
    if (this.ownersOf(run.id).outside) return { ...base, status: "out_of_scope" };
    if (!this.q.content) return { ...base, file, status: "available" };
    const source = await this.reader.feedback(run, file.path, this.signal).catch(() => null);
    if (!source)
      return { ...base, file, status: "unavailable", reason: "cannot read solve feedback" };
    if (source.digest !== file.digest)
      return { ...base, file, status: "changed", reason: "solve feedback was replaced" };
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(source.data);
      const redactor = this.reader.redactor(run);
      const deliver = (document: string) => {
        const parsed = JSON.parse(document);
        const clean = deliverDocument(parsed, this.q, redactor, "solve_feedback", []);
        return JSON.stringify(clean) === JSON.stringify(parsed) ? document : JSON.stringify(clean);
      };
      const content = file.path.endsWith(".jsonl")
        ? text
            .split("\n")
            .map((line) => (line.trim() ? deliver(line) : line))
            .join("\n")
        : deliver(text);
      return { ...base, file, status: "available", content };
    } catch (error) {
      return error instanceof TrajectoryExportError
        ? { ...base, file, status: "withheld", reason: error.message }
        : { ...base, file, status: "unconvertible", reason: "invalid UTF-8 JSON feedback" };
    }
  }

  private async artifacts(e: ReportEntry): Promise<ArtifactsEvidence> {
    const runs: ArtifactsEvidence["runs"] = [];
    let outside = false;
    const failures: string[] = [];
    const phases = [
      [e.solveRunId, "solve"],
      [e.verifyRunId, "verify"],
    ] as const;
    for (const [id, phase] of phases) {
      if (!id || (phase === "verify" && id === e.solveRunId)) continue;
      const run = this.run(id);
      if (!run) {
        failures.push(`the ${phase} Run ${id} is no longer recorded`);
        continue;
      }
      if (this.ownersOf(run.id).outside) {
        outside = true;
        continue;
      }
      try {
        let listing = this.listings.get(run.id);
        if (!listing) {
          listing = this.reader.artifacts(run);
          this.listings.set(run.id, listing);
        }
        const { files, truncated } = await listing;
        runs.push({ run: run.id, phase, files, truncated });
      } catch (error) {
        failures.push(`cannot list artifacts for ${phase} Run ${id}: ${(error as Error).message}`);
      }
    }
    if (outside)
      return {
        status: "out_of_scope",
        runs,
        reason: "a Run also holds samples outside this selection",
      };
    if (failures.length) return { status: "unavailable", runs, reason: failures.join(", ") };
    if (!runs.length) return { status: "missing", runs, reason: "no Runs recorded" };
    return { status: runs.some((r) => r.truncated) ? "truncated" : "available", runs };
  }

  private verification(e: ReportEntry): VerificationEvidence {
    if (e.evaluation === "pending")
      return { status: "missing", verdict: null, reason: "the sample was not scored" };
    // The adopted attempt's own verifier and origin, also for retried or merged attempts.
    const scoring = this.scoring(e);
    const verification = scoring?.verification;
    const { review, changed, reason } = this.review(e);
    const item: VerificationEvidence = {
      status: changed ? "changed" : "available",
      ...(verification ? { by: verification.by, environment: verification.environment } : {}),
      ...(scoring?.source ? { source: scoring.source } : {}),
      verdict: e.verdict ?? null,
      ...(e.verdict ? {} : { reason: "this revision predates frozen verdicts" }),
      ...(reason && !review ? { reason } : {}),
    };
    if (!review) return item;
    try {
      item.review = deliverDocument(
        { items: review.items, details: review.details, files: review.files },
        this.q,
        this.reader.redactor(this.run(e.solveRunId) ?? undefined),
        `verification.review`,
        [],
      );
    } catch (error) {
      if (!(error instanceof TrajectoryExportError)) throw error;
      return { ...item, status: "withheld", reason: error.message };
    }
    return item;
  }

  private usage(s: ReportSample): UsageEvidence {
    const e = s.entry;
    if (!e.solveRunId)
      return {
        status: "missing",
        run: null,
        wallSeconds: null,
        tokens: null,
        tasks: [e.task],
        complete: false,
        reason: "no solve Run",
      };
    const cost = this.report.methods
      .find((m) => m.method === s.method)
      ?.costs?.find((c) => c.run === e.solveRunId);
    if (cost)
      return {
        status: "available",
        run: cost.run,
        wallSeconds: cost.wallSeconds,
        tokens: cost.tokens,
        tasks: cost.tasks,
        complete: cost.complete,
      };
    return {
      status: e.tokens === undefined ? "missing" : "available",
      run: e.solveRunId,
      wallSeconds: null,
      tokens: e.tokens ?? null,
      tasks: [e.task],
      complete: false,
      ...(e.tokens === undefined ? { reason: "this revision recorded no usage" } : {}),
    };
  }
}
