import type { Run, RunSpecInput } from "@zjunlp/orbit/contracts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CopyButton, Link, toast } from "../../components/ui.tsx";
import { api, HttpError, req } from "../../lib/api.ts";
import { dateTime } from "../../lib/format.ts";
import { setQuery, useLocation } from "../../lib/router.ts";
import { useAsync } from "../../lib/use.ts";
import {
  checkedWarmLookup,
  freezeWarmCreation,
  frozenWarmCreation,
  knownWarmRun,
  observedRunId,
  persistWarmCreation,
  rememberWarmRun,
  restoreWarmCreation,
  type WarmCreationDraft,
  warmCreationDigest,
  warmCreationHref,
  warmCreationQuery,
  warmCreationRunIssue,
} from "./warm-creation-draft.ts";

interface Progress {
  draft: WarmCreationDraft;
  saved: boolean;
  pending: boolean;
  postStarted: boolean;
  error?: string;
  conflict?: boolean;
}

function currentRequest(id: string): boolean {
  const query = new URLSearchParams(location.search);
  return (
    location.pathname === "/evolution" &&
    [null, "environments"].includes(query.get("tab")) &&
    warmCreationQuery(query).requestId === id
  );
}

export function useWarmCreation(
  onStart: (requestId: string) => { created: (run: Run) => void; current: () => boolean },
) {
  const loc = useLocation();
  const request = warmCreationQuery(loc.query);
  const [progress, setProgress] = useState<Progress | null>(null);
  const pending = useRef(new Set<string>());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const send = async (
    initial: WarmCreationDraft,
    saved: boolean,
    check?: (details: string[]) => void,
  ) => {
    const body = frozenWarmCreation(initial);
    const id = initial.requestId;
    if (!body || pending.current.has(id) || initial.runId || knownWarmRun(id)) return;
    const context = onStart(id);
    let draft = initial;
    let postStarted = false;
    pending.current.add(id);
    setProgress({ draft, saved, pending: true, postStarted });
    const update = (change: Partial<Progress>) => {
      if (mounted.current)
        setProgress((previous) =>
          previous?.draft.requestId === id ? { ...previous, ...change } : previous,
        );
    };
    const observe = (run: unknown) => {
      const foundId = observedRunId(run);
      if (!foundId) return;
      draft = rememberWarmRun(draft, foundId);
      update({ draft });
      if (mounted.current && currentRequest(id)) setQuery({ warmRun: draft.runId ?? null });
    };
    try {
      const expectedDigest = await warmCreationDigest(draft);
      const found = checkedWarmLookup(await api.runSubmission(id));
      if (found) {
        observe(found);
        const problem = warmCreationRunIssue(found, id, draft.runId, expectedDigest);
        if (problem) throw new Error(problem);
        return;
      }
      if (check) {
        const report = await req<{
          checks: { name: string; ok: boolean; detail: string; warn?: boolean }[];
        }>("/runs/check", { method: "POST", body: JSON.stringify(body.input.spec) });
        check(
          report.checks
            .filter((item) => !item.ok || item.warn)
            .map((item) => `${item.name}: ${item.detail}`),
        );
        if (report.checks.some((item) => !item.ok))
          throw new Error("Resolve the failed checks before creating this environment.");
      }
      const current = warmCreationQuery(new URLSearchParams(location.search));
      if (knownWarmRun(id) || (current.requestId === id && current.runId)) return;
      postStarted = true;
      update({ postStarted });
      const run = await api.submit(body.input, body.folder);
      observe(run);
      const problem = warmCreationRunIssue(run, id, draft.runId, expectedDigest);
      if (problem) throw new Error(problem);
      context.created(run);
    } catch (cause) {
      const error =
        cause instanceof HttpError && cause.status === 404 && !postStarted
          ? "The daemon could not confirm support for recoverable Run creation. No creation request was sent by this attempt. Update the daemon or check again."
          : cause instanceof Error
            ? cause.message
            : String(cause);
      update({ draft, error, conflict: cause instanceof HttpError && cause.status === 409 });
      if (!mounted.current || !context.current())
        toast(`Environment request ${id}: ${error}. Use its recovery link to check the result.`);
    } finally {
      pending.current.delete(id);
      update({ pending: false });
    }
  };
  return {
    request,
    progress,
    begin(spec: RunSpecInput, check: (details: string[]) => void) {
      const query = new URLSearchParams(location.search);
      if (query.has("warmRequest") || query.has("warmRun"))
        throw new Error(
          "Check the existing request or explicitly open a separate setup before creating another environment.",
        );
      if (!crypto.randomUUID)
        throw new Error("Open Orbit using HTTPS or localhost to create a recoverable request.");
      const draft = freezeWarmCreation(crypto.randomUUID(), spec);
      setQuery({ warmRequest: draft.requestId, warmRun: null });
      return send(draft, persistWarmCreation(draft), check);
    },
    retry: (draft: WarmCreationDraft) =>
      send(draft, restoreWarmCreation(draft.requestId)?.snapshot === draft.snapshot),
  };
}

export function WarmCreationRecovery({
  requestId,
  knownRunId,
  progress,
  onRetry,
  onSeparate,
  onResolved,
}: {
  requestId: string;
  knownRunId?: string;
  progress: Progress | null;
  onRetry: (draft: WarmCreationDraft) => Promise<void>;
  onSeparate: () => void;
  onResolved: (requestId: string, runId: string) => void;
}) {
  const loc = useLocation();
  const [restored] = useState(() => restoreWarmCreation(requestId));
  const active = progress?.draft.requestId === requestId ? progress : null;
  const draft = active?.draft ?? restored;
  const body = draft && frozenWarmCreation(draft);
  const [observed, setObserved] = useState(knownRunId ?? draft?.runId ?? knownWarmRun(requestId));
  const id = knownRunId ?? observed ?? draft?.runId ?? knownWarmRun(requestId);
  useLayoutEffect(() => {
    if (id)
      rememberWarmRun(
        { ...(draft ?? { version: 1, requestId, createdAt: new Date().toISOString() }), runId: id },
        id,
      );
  }, [id, requestId, draft]);
  const lookup = useAsync(
    async (signal) => checkedWarmLookup(await api.runSubmission(requestId, signal)),
    [requestId, active?.pending, id],
    { resetKey: `${requestId}:${id ?? ""}` },
  );
  const found = lookup.error ? undefined : lookup.data;
  const digest = useAsync(
    () => (draft && body ? warmCreationDigest(draft) : Promise.resolve(undefined)),
    [draft?.snapshot],
    { resetKey: draft?.snapshot },
  );
  const problem = found
    ? (warmCreationRunIssue(found, requestId, id, digest.data) ??
      (body && digest.error
        ? "The original inputs could not be checked against this Run receipt. Inspect the Run before continuing."
        : null))
    : null;
  const ready = !body || (!digest.loading && !digest.error && Boolean(digest.data));
  useEffect(() => {
    if (!found) return;
    const next = rememberWarmRun(
      {
        ...(draft ?? { version: 1, requestId, createdAt: new Date().toISOString() }),
        runId: id ?? draft?.runId,
      },
      found.id,
    );
    setObserved(id ?? next.runId);
    if (currentRequest(requestId)) setQuery({ warmRun: id ?? next.runId ?? null });
  }, [requestId, found, draft, id]);
  useEffect(() => {
    if (found && !problem && ready) onResolved(requestId, found.id);
  }, [found, problem, ready, requestId, onResolved]);
  const missing = Boolean(id && lookup.data === null && !lookup.loading && !lookup.error);
  const retry = Boolean(body && draft && !id && !found && !active?.conflict);
  const notSent = Boolean(active?.error && !active.postStarted && !id);
  const href = warmCreationHref(requestId, id);
  const [expanded, setExpanded] = useState(false);
  const compact = Boolean(
    found &&
      !problem &&
      ready &&
      !lookup.loading &&
      !active?.pending &&
      !active?.conflict &&
      loc.query.get("environment") === found.id,
  );
  const openQuery = new URLSearchParams(loc.query);
  openQuery.set("tab", "environments");
  openQuery.set("warmRequest", requestId);
  if (found) {
    openQuery.set("warmRun", found.id);
    openQuery.set("environment", found.id);
  }
  return (
    <section className="card warm-creation-recovery" aria-label="Environment request recovery">
      <details
        className="warm-creation-details"
        open={!compact || expanded}
        onToggle={(event) => {
          if (compact) setExpanded(event.currentTarget.open);
          else if (!event.currentTarget.open) event.currentTarget.open = true;
        }}
      >
        <summary className="card-h" aria-label="Creation request details" aria-disabled={!compact}>
          {compact ? (
            <>
              Creation confirmed · {found?.spec?.name ?? found?.id}
              <small>Request details</small>
            </>
          ) : problem ? (
            "Request result needs review"
          ) : missing ? (
            "Recorded Run not found"
          ) : found ? (
            "Environment found"
          ) : active?.pending ? (
            "Checking and creating environment"
          ) : notSent ? (
            "Creation request not sent"
          ) : (
            "Result not confirmed"
          )}
        </summary>
        <div
          className="card-b col"
          style={{ gap: 12 }}
          onKeyDownCapture={() => setExpanded(true)}
          onFocusCapture={(event) => {
            if (event.target instanceof HTMLElement && event.target.matches(":focus-visible"))
              setExpanded(true);
          }}
        >
          <div className="row" style={{ flexWrap: "wrap" }}>
            <span>
              Request <code>{requestId}</code>
            </span>
            <CopyButton text={new URL(href, window.location.origin).href} label="recovery link" />
          </div>
          {problem ? (
            <p role="alert">{problem}</p>
          ) : missing ? (
            <p>
              The previously observed Run <code>{id}</code> is no longer returned by this request
              lookup. It may have been deleted. It will not be recreated.
            </p>
          ) : found ? (
            <p>
              {ready
                ? body
                  ? "The retained Run receipt matches the frozen request. Open it when ready."
                  : "The daemon found a Run with this request ID. The original request body is unavailable; inspect its recorded configuration."
                : "Checking the Run receipt against the frozen request…"}
            </p>
          ) : (
            <p>
              {notSent
                ? "This attempt stopped before sending a creation request. Review its checks or retry the frozen inputs."
                : "The daemon may have accepted the original request. A lookup with no result does not prove it failed or finished; check again or retry the same saved request."}
            </p>
          )}
          {active?.error && (!found || problem || !ready) && (
            <p className="callout" role="alert">
              {active.error}
            </p>
          )}
          {lookup.error && (
            <p className="callout" role="alert">
              Could not check the result: {lookup.error}. Creation is not retried automatically.
            </p>
          )}
          {active && !active.saved && body && !id && (
            <p role="status">
              Browser storage could not save the request body. Retry can use the original inputs
              while this page remains open; after refresh only lookup may be available.
            </p>
          )}
          {!body && !id && !found && (
            <p role="status">
              The original request body is unavailable. Only result lookup is available; edited or
              default form values will not recreate it.
            </p>
          )}
          {active?.conflict && (
            <p role="status">
              The daemon rejected reuse of this request ID with different inputs. Check its result;
              do not replace the frozen request.
            </p>
          )}
          {body && (
            <details>
              <summary>Original inputs · {draft && dateTime(draft.createdAt)}</summary>
              <dl className="kv" style={{ marginTop: 10 }}>
                <dt>Name</dt>
                <dd>{body.input.spec.name || "Unnamed environment"}</dd>
                <dt>Image</dt>
                <dd>{body.input.spec.image || "As submitted"}</dd>
                <dt>Command</dt>
                <dd>
                  <code>{body.input.spec.command.join(" ")}</code>
                </dd>
                <dt>Folder</dt>
                <dd>{body.folder || "None"}</dd>
              </dl>
              <p className="muted">Retry uses these frozen inputs, not later form edits.</p>
            </details>
          )}
          {found && (
            <p>
              Recorded environment: <strong>{found.spec?.name ?? found.id}</strong> ·{" "}
              {found.spec?.image ?? "Image as recorded"}
            </p>
          )}
          <div className="row" style={{ flexWrap: "wrap" }}>
            {found && !problem && ready && (
              <Link className="btn primary" href={`/evolution?${openQuery}`}>
                Open environment
              </Link>
            )}
            {id && (!found || problem) && (
              <Link className="btn" href={`/runs/${encodeURIComponent(id)}`}>
                Inspect observed Run
              </Link>
            )}
            <button className="btn" type="button" disabled={lookup.loading} onClick={lookup.reload}>
              {lookup.loading ? "Checking result…" : "Check result"}
            </button>
            {retry && draft && (
              <button
                className="btn primary"
                type="button"
                disabled={Boolean(active?.pending) || lookup.loading}
                onClick={() => void onRetry(draft)}
              >
                {active?.pending ? "Working…" : "Retry same request"}
              </button>
            )}
          </div>
          <p className="muted">
            {found && !problem && ready ? (
              <>
                Open a separate setup to create another environment. This result remains available
                through its <Link href={href}>recovery link</Link>.
              </>
            ) : (
              <>
                To change inputs, open a separate setup. Starting it creates another request; the
                original may still finish. Keep this <Link href={href}>recovery link</Link> and
                check it first to avoid a duplicate environment.
              </>
            )}
          </p>
          <button className="btn ghost" type="button" onClick={onSeparate}>
            Review setup for a separate request
          </button>
        </div>
      </details>
    </section>
  );
}
