"""Measured chain progress and causal forecasts from a comparable workload bucket."""
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime
import re
from statistics import mean, median


def _integer(value, minimum=0):
    if type(value) is not int or not minimum <= value < 2**53:
        raise ValueError(f"expected a safe integer >= {minimum}")
    return value


def _timestamp(value):
    if not isinstance(value, str):
        raise ValueError("missing lease boundary")
    stamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if stamp.tzinfo is None:
        raise ValueError("lease boundaries require a timezone")
    return round(stamp.timestamp() * 1000)


@dataclass(frozen=True)
class SchedulingObservation:
    """One closed batch. All times use milliseconds on a common clock.

    issued_ms is the decision time. known_ms is when *all* labels became known,
    including the successor's actual work if continued. Pass continued=False
    for an observed non-expansion, None for a final batch or unknown edge.
    gap_ms measures feedback to successor readiness. work_ms sums the successor's
    physical leases, including cleanup, across all its Jobs.
    """
    issued_ms: int
    known_ms: int
    solve_ms: tuple[int, ...]
    verify_ms: tuple[int, ...] = ()
    continued: bool | None = None
    gap_ms: int | None = None
    work_ms: int | None = None

    def __post_init__(self):
        for key in ("solve_ms", "verify_ms"):
            values = tuple(_integer(ms, 1) for ms in getattr(self, key))
            object.__setattr__(self, key, values)
        if _integer(self.known_ms) <= _integer(self.issued_ms) or not self.solve_ms:
            raise ValueError("expected a closed batch with solve measurements")
        if self.continued is not None and type(self.continued) is not bool:
            raise ValueError("continued must be a boolean or None")
        if self.continued:
            _integer(self.gap_ms)
            _integer(self.work_ms, 1)
        elif self.gap_ms is not None or self.work_ms is not None:
            raise ValueError("only an observed successor can supply gap_ms and work_ms")

    @classmethod
    def from_timelines(cls, timelines, *, issued_ms, known_ms, **edge):
        """Read complete local 'bench timeline --json' Jobs of a single batch."""
        phases = {"solve": [], "verify": []}
        seen = set()
        for job in timelines:
            if not job.get("runs") or _timestamp(job.get("endedAt")) > known_ms:
                raise ValueError("expected completed Jobs by known_ms")
            for run in job["runs"]:
                if run["runId"] in seen or run["phase"] not in phases:
                    raise ValueError("duplicate Run or unsupported phase")
                seen.add(run["runId"])
                start = _timestamp(run["at"].get("leased"))
                end = _timestamp(run["at"].get("released"))
                if not issued_ms <= start < end <= known_ms:
                    raise ValueError("lease outside observation window")
                phases[run["phase"]].append(end - start)
        return cls(issued_ms, known_ms, tuple(phases["solve"]), tuple(phases["verify"]), **edge)


def _estimator(statistic):
    if statistic not in ("mean", "median"):
        raise ValueError("expected mean or median")
    aggregate = median if statistic == "median" else mean
    return lambda values: _integer(round(aggregate(values)))


def _successor(rows, estimate):
    eligible = sum(row.continued is not None for row in rows)
    observed = [row for row in rows if row.continued]
    if not observed:
        return (0.0 if eligible else None), None
    return len(observed) / eligible, {
        "gapMs": estimate(row.gap_ms for row in observed),
        "workMs": estimate(row.work_ms for row in observed),
    }


def scheduling_progress(improvement_ms, *, released_at_ms):
    """Snapshot one chain's completed improvement rounds since the common Unix-ms release.

    Pass one measured duration per round that produced evaluable candidates,
    including the current round. Start with an empty sequence. Reuse the same
    snapshot for siblings, screening, expansion, verification and retries.
    """
    durations = tuple(_integer(ms) for ms in improvement_ms)
    return {"rounds": len(durations), "sumMs": _integer(sum(durations)),
            "releasedAtMs": _integer(released_at_ms)}


def predict_workload(history, *, chain, batch, as_of_ms, terminal=False, next_runs=None,
                     statistic="median", progress=None):
    """Return request['workload'], keeping identifiers and explicit progress on cold start.

    Supply a single comparable history (e.g. method, benchmark, stage and
    execution conditions). next_runs=(solves, verifies) gives the known
    physical counts *if* the next batch arrives, with the same service profile.
    Pass scheduling_progress(...) independently of this forecast history.
    Freeze this hint for the whole batch and reuse the request on retries.
    """
    for label in (chain, batch):
        if not isinstance(label, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}", label):
            raise ValueError("invalid chain or batch identifier")
    estimate = _estimator(statistic)
    if type(terminal) is not bool:
        raise ValueError("expected a boolean terminal flag")
    if next_runs is not None:
        solves, verifies = next_runs
        if terminal or _integer(solves) + _integer(verifies) == 0:
            raise ValueError("expected positive total counts for a possible successor")

    _integer(as_of_ms)
    hint = {"chain": chain, "batch": batch}
    if progress is not None:
        if not isinstance(progress, Mapping) or progress.keys() != {"rounds", "sumMs", "releasedAtMs"}:
            raise ValueError("expected rounds, sumMs and releasedAtMs in progress")
        snapshot = {key: _integer(value) for key, value in progress.items()}
        if snapshot["rounds"] == 0 and snapshot["sumMs"] != 0:
            raise ValueError("zero improvement rounds require zero sumMs")
        hint["progress"] = snapshot
    rows = [row for row in history if row.known_ms < as_of_ms]
    if not rows:
        return hint
    hint["solveMs"] = estimate(ms for row in rows for ms in row.solve_ms)
    verify = [ms for row in rows for ms in row.verify_ms]
    if verify:
        hint["verifyMs"] = estimate(verify)
    if terminal:
        return hint
    probability, forecast = _successor(rows, estimate)
    if forecast is None:
        return hint
    if next_runs is not None:
        if verifies and not verify:
            return hint
        work = solves * hint["solveMs"] + verifies * hint.get("verifyMs", 0)
        forecast["workMs"] = _integer(work, 1)
    hint["next"] = {**forecast, "probability": probability}
    return hint


def prediction_errors(history, *, statistic="median"):
    """Walk-forward diagnostics without known counts. WAPE is a ratio.

    Score continuation on all labeled edges with past observations, even
    before the first expansion. Gap and work errors are conditional on an
    actual successor and an available forecast.
    """
    estimate = _estimator(statistic)
    rows = list(history)
    brier, gaps, errors, actual = [], [], [], []
    for row in rows:
        if row.continued is None:
            continue
        past = [old for old in rows if old.known_ms < row.issued_ms]
        probability, forecast = _successor(past, estimate)
        if probability is None:
            continue
        brier.append((probability - row.continued) ** 2)
        if row.continued and forecast:
            gaps.append(abs(forecast["gapMs"] - row.gap_ms))
            errors.append(abs(forecast["workMs"] - row.work_ms))
            actual.append(row.work_ms)
    return {"edges": len(brier), "successors": len(actual),
            "brier": mean(brier) if brier else None, "gapMaeMs": mean(gaps) if gaps else None,
            "workWape": sum(errors) / sum(actual) if actual else None}
