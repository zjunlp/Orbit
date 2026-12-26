import type { BenchRescoreResult } from "@zjunlp/orbit/contracts";
import { useState } from "react";
import { api } from "../../lib/api.ts";

export function useRescore(job: string, reload: () => void, trial?: string) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<BenchRescoreResult | null>(null);

  const submit = async (evidence: boolean, count: number) => {
    const scope = trial ? "this trial" : `${count} finished trial${count === 1 ? "" : "s"}`;
    const prompt = evidence
      ? `Recheck saved evidence for ${scope}? The browser is not restored.`
      : `Rescore ${scope}? Eligible trials get a new verification run from saved solve output.`;
    if (pending || !confirm(`${prompt} The Agent is not rerun. Earlier results remain in history.`))
      return;
    setPending(true);
    setError(null);
    setResult(null);
    try {
      setResult(await api.benchRescore(job, trial ? { trials: [trial] } : {}));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      // A lost response does not mean the daemon rejected the request.
      reload();
      setPending(false);
    }
  };

  const notice = pending ? (
    <div className="callout" role="status">
      Requesting verification…
    </div>
  ) : error ? (
    <div className="callout rescore-result" role="alert">
      Could not confirm verification · {error}
    </div>
  ) : result ? (
    <div className="callout rescore-result">
      <span role="status">
        Verification requested for {result.trials.length} trial
        {result.trials.length === 1 ? "" : "s"}.
      </span>
      {result.skipped.length > 0 && (
        <details>
          <summary>Skipped {result.skipped.length} · View reasons</summary>
          <div>{result.skipped.map((item) => `${item.trial} · ${item.reason}`).join("\n")}</div>
        </details>
      )}
    </div>
  ) : null;
  return { pending, submit, notice };
}
