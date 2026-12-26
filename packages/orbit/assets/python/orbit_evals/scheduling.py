"""Measured chain progress and causal forecasts from a comparable workload bucket."""
from bisect import insort
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from time import time_ns
import re
from statistics import mean, median

from .checkpoint import EvaluationConflict, Ticket, claim, fingerprint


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


class ChainSchedule:
    """Freeze provider-side batch hints under one experiment's existing work root.

    Each proposal contributes once when its first evaluable candidate is ready.
    A repeated batch (including replay after a restart) always gets its original
    hint. Other evaluation phases consume the latest completed depth.
    """

    def __init__(self, work_root, *, chain, released_at_ms, history=(), plan=None):
        _label(chain)
        self.chain = chain
        self.released_at_ms = _integer(released_at_ms)
        self.history = tuple(SchedulingObservation(**row) for row in history)
        self.directory = Path(work_root).resolve() / "scheduling" / chain
        identity = [chain, released_at_ms, history]
        self.plan = None
        if plan is not None:
            if self.history:
                raise ValueError("a scheduling plan cannot use imported forecast history")
            self.plan = self._prepare_plan(plan)
            identity.append(plan)
        self.identity = fingerprint(identity)

    def _prepare_plan(self, plan):
        """Providers validate their explicit protocol before freezing any batch."""
        raise ValueError("this provider does not implement a scheduling plan")

    def _transition(self, previous, batch):
        """Return this search stage and whether it continued the previous opportunity.

        Frameworks can omit a label for an unknown edge or return (None, None)
        for held-out work that must not participate in online estimation.
        """
        return "step", True

    def __call__(self, *, batch, proposal=None, elapsed_ms=None):
        _label(batch)
        if (proposal is None) != (elapsed_ms is None):
            raise ValueError("proposal and elapsed_ms must be supplied together")
        if proposal is not None:
            _label(proposal)
            _integer(elapsed_ms)
        with claim(self.directory):
            receipt = Ticket(self.directory / "progress.json")
            data = receipt.read() if receipt.path.exists() else {
                "identity": self.identity, "batches": {}, "durations": {},
            }
            if data["identity"] != self.identity:
                raise EvaluationConflict("changed release, forecast history or scheduling plan for this chain")
            batches, durations = data["batches"], data["durations"]
            if batch in batches:
                saved = batches[batch]
                if proposal is not None and saved["proposal"] != proposal:
                    raise EvaluationConflict("batch already belongs to another proposal")
                return saved["hint"]
            # Ticket serialization sorts dictionary keys. Follow the explicit search order.
            previous = data.get("lastSearchBatch")
            stage, continued = self._transition(previous, batch)
            repeated = proposal is not None and proposal in durations
            if stage is None and proposal is not None:
                raise ValueError("held-out batches cannot advance search progress")
            if repeated:
                progress = batches[durations[proposal]["batch"]]["hint"]["progress"]
            else:
                if proposal is not None:
                    durations[proposal] = {"batch": batch, "ms": elapsed_ms}
                progress = scheduling_progress((d["ms"] for d in durations.values()),
                                               released_at_ms=self.released_at_ms)
            hint = predict_workload(self.history if stage is not None else (),
                                    chain=self.chain, batch=batch,
                                    as_of_ms=time_ns() // 1_000_000, progress=progress)
            if stage is not None:
                _label(stage)
                online = {"stage": stage}
                if previous is not None:
                    online["previous"] = previous
                    if continued is not None:
                        online["continued"] = continued
                        if continued:
                            online["gapMs"] = 0 if repeated or proposal is None else elapsed_ms
                hint["online"] = online
                if self.plan is not None:
                    hint["structure"] = self.plan.structure(batch)
                data["lastSearchBatch"] = batch
            batches[batch] = {"proposal": proposal, "hint": hint}
            receipt._save(data)
            return hint

    def check(self, workload, *, solves=None):
        if not workload or workload.get("chain") != self.chain:
            raise EvaluationConflict("missing scheduling workload from the framework or wrong chain")
        _label(workload.get("batch"))
        receipt = Ticket(self.directory / "progress.json")
        if not receipt.path.exists():
            raise EvaluationConflict("missing framework progress snapshot")
        data = receipt.read()
        saved = data["batches"].get(workload["batch"])
        if data["identity"] != self.identity or not saved or saved["hint"] != workload:
            raise EvaluationConflict("workload differs from the frozen framework snapshot")
        if "structure" in workload:
            structure = workload["structure"]
            if fingerprint(structure) != fingerprint(saved["hint"]["structure"]):
                raise EvaluationConflict("structure differs from the frozen scheduling plan")
            if solves is not None and structure["current"]["solves"] != _integer(solves, 1):
                raise EvaluationConflict("solve count differs from the frozen scheduling plan")


def _label(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}", value):
        raise ValueError("invalid chain, batch or proposal identifier")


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
        _label(label)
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
    rows = sorted((r for r in history if r.continued is not None), key=lambda r: r.issued_ms)
    closed = sorted(rows, key=lambda r: r.known_ms)
    past = expanded = total_gap = total_work = 0
    delays, work = [], []
    brier, gaps, errors, actual = [], [], [], []
    for row in rows:
        while past < len(closed) and closed[past].known_ms < row.issued_ms:
            old = closed[past]
            past += 1
            if old.continued:
                expanded += 1
                if statistic == "mean":
                    total_gap += old.gap_ms
                    total_work += old.work_ms
                else:
                    insort(delays, old.gap_ms)
                    insort(work, old.work_ms)
        if not past:
            continue
        brier.append((expanded / past - row.continued) ** 2)
        if row.continued and expanded:
            if statistic == "mean":
                gap_ms, work_ms = round(total_gap / expanded), round(total_work / expanded)
            else:
                middle = slice((expanded - 1) // 2, expanded // 2 + 1)
                gap_ms, work_ms = estimate(delays[middle]), estimate(work[middle])
            gaps.append(abs(gap_ms - row.gap_ms))
            errors.append(abs(work_ms - row.work_ms))
            actual.append(row.work_ms)
    return {"edges": len(brier), "successors": len(actual),
            "brier": mean(brier) if brier else None, "gapMaeMs": mean(gaps) if gaps else None,
            "workWape": sum(errors) / sum(actual) if actual else None}
