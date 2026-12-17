"""Scheduling predictions use lease boundaries and already known feedback edges."""
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from unittest.mock import patch
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "packages/orbit/assets/python"))
from orbit_evals import ChainSchedule, EvaluationConflict, SchedulingObservation, predict_workload, prediction_errors, scheduling_progress


class ProgressTests(unittest.TestCase):
    def setUp(self):
        root = TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = root.name
        self.chain = ChainSchedule(self.root, chain="swe.dgm", released_at_ms=100)

    def test_siblings_expansion_and_replay_restore_the_frozen_depth(self):
        initial = self.chain(batch="initial")
        self.assertEqual(initial["progress"], {"releasedAtMs": 100, "rounds": 0, "sumMs": 0})
        first = self.chain(batch="train-1", proposal="dgm-1", elapsed_ms=350)
        self.assertNotIn("solveMs", first)
        self.assertEqual(self.chain(batch="train-1", proposal="dgm-1", elapsed_ms=900), first)
        self.assertEqual(self.chain(batch="dev-1")["progress"], first["progress"])
        first["progress"]["rounds"] = 99
        reopened = ChainSchedule(self.root, chain="swe.dgm", released_at_ms=100)
        second = reopened(batch="train-3", proposal="dgm-3", elapsed_ms=500)
        self.assertEqual(second["progress"], {"releasedAtMs": 100, "rounds": 2, "sumMs": 850})
        old = reopened(batch="train-1")
        self.assertEqual(old["progress"], {"releasedAtMs": 100, "rounds": 1, "sumMs": 350})
        self.assertEqual(reopened(batch="late", proposal="dgm-1", elapsed_ms=0)["progress"],
                         old["progress"])
        self.assertEqual(reopened(batch="validation")["progress"], second["progress"])
        self.assertEqual(reopened(batch="initial"), initial)
        independent = ChainSchedule(self.root, chain="tb.dgm", released_at_ms=100)
        self.assertEqual(independent(batch="initial")["progress"]["rounds"], 0)
        with self.assertRaises(EvaluationConflict):
            reopened.check(first)

    def test_search_order_survives_sorted_receipts_and_late_replays(self):
        first = self.chain(batch="train-8")
        self.assertEqual(first["online"], {"stage": "step"})
        second = self.chain(batch="train-10", proposal="dgm-10", elapsed_ms=101)
        self.assertEqual(second["online"], {
            "stage": "step", "previous": "train-8", "continued": True, "gapMs": 101,
        })
        restored = ChainSchedule(self.root, chain="swe.dgm", released_at_ms=100)
        self.assertEqual(restored(batch="train-8"), first)
        self.assertEqual(restored(batch="train-10", proposal="dgm-10", elapsed_ms=7), second)
        third = restored(batch="train-12", proposal="dgm-12", elapsed_ms=333)
        self.assertEqual(third["online"], {
            "stage": "step", "previous": "train-10", "continued": True, "gapMs": 333,
        })
        self.assertEqual(third["progress"]["sumMs"], 434)
        with self.assertRaises(EvaluationConflict):
            restored.check({**third, "online": second["online"]})

    def test_legacy_hints_remain_frozen_without_guessing_search_order(self):
        old = {"chain": "swe.dgm", "batch": "initial",
               "progress": scheduling_progress([], released_at_ms=100)}
        self.chain.directory.mkdir(parents=True)
        (self.chain.directory / "progress.json").write_text(json.dumps({
            "identity": self.chain.identity, "durations": {},
            "batches": {"initial": {"proposal": None, "hint": old}},
        }))
        self.assertEqual(self.chain(batch="initial"), old)
        self.assertEqual(self.chain(batch="next")["online"], {"stage": "step"})
        self.chain.check(old)

    def test_resume_cannot_change_chain_identity_or_proposal(self):
        self.chain(batch="screen", proposal="gepa-1", elapsed_ms=17)
        for options in ({"batch": "../x"}, {"batch": "x", "proposal": "g"},
                        {"batch": "x", "elapsed_ms": 0},
                        {"batch": "x", "proposal": "y", "elapsed_ms": -1}):
            with self.assertRaises(ValueError):
                self.chain(**options)
        with self.assertRaises(EvaluationConflict):
            self.chain(batch="screen", proposal="other", elapsed_ms=1)
        other = ChainSchedule(self.root, chain="swe.dgm", released_at_ms=101)
        with self.assertRaises(EvaluationConflict):
            other(batch="other")
        self.assertEqual(self.chain(batch="dev")["progress"]["rounds"], 1)

    def test_progress_is_independent_of_history_and_future_observations(self):
        history = [{"issued_ms": 0, "known_ms": 900, "solve_ms": [300]},
                   {"issued_ms": 0, "known_ms": 1000, "solve_ms": [900]}]
        schedule = ChainSchedule(self.root, chain="gepa", released_at_ms=1, history=history)
        with patch("orbit_evals.scheduling.time_ns", return_value=1_000_000_000):
            screen = schedule(batch="screen", proposal="gepa-1", elapsed_ms=42)
        self.assertEqual(screen["solveMs"], 300)
        self.assertEqual(schedule(batch="screen"), screen)
        expanded = schedule(batch="dev")
        self.assertEqual(expanded["solveMs"], 600)
        self.assertEqual(expanded["online"], {
            "stage": "step", "previous": "screen", "continued": True, "gapMs": 0,
        })
        self.assertEqual(expanded["progress"], screen["progress"])
        with self.assertRaises(EvaluationConflict):
            ChainSchedule(self.root, chain="gepa", released_at_ms=1)(batch="dev")


class PredictionTests(unittest.TestCase):
    def setUp(self):
        self.request = dict(chain="gepa.1", batch="b-2", as_of_ms=5000)
        self.expanded = SchedulingObservation(0, 1000, (100, 200), (10, 30), True, 0, 300)
        self.skipped = SchedulingObservation(1100, 1600, (110,), continued=False)
        self.final = SchedulingObservation(2000, 4500, (2000,))

    def test_cold_start_and_strict_causality(self):
        metadata = {"chain": "gepa.1", "batch": "b-2"}
        self.assertEqual(predict_workload([], **self.request), metadata)
        rows = [self.expanded, SchedulingObservation(800, 5000, (3000,), continued=False),
                SchedulingObservation(3000, 6500, (1000,), (500,), True, 90, 600)]
        initial = scheduling_progress([], released_at_ms=100)
        self.assertEqual(initial, {"rounds": 0, "sumMs": 0, "releasedAtMs": 100})
        self.assertEqual(predict_workload(rows[1:], progress=initial, **self.request),
                         {**metadata, "progress": initial})
        self.assertEqual(predict_workload(rows, **self.request), {
            "chain": "gepa.1", "batch": "b-2", "solveMs": 150, "verifyMs": 20,
            "next": {"gapMs": 0, "workMs": 300, "probability": 1},
        })

    def test_progress_is_independent_of_forecast_history_and_batch_count(self):
        progress = scheduling_progress([900, 1300], released_at_ms=100)
        screen = predict_workload([], progress=progress, **self.request)
        expand = predict_workload([self.expanded], progress=progress, terminal=True,
                                  **{**self.request, "batch": "b-2-expand"})
        progress["rounds"] += 1
        self.assertEqual(screen["progress"], {"rounds": 2, "sumMs": 2200, "releasedAtMs": 100})
        self.assertEqual(expand["progress"], screen["progress"])
        self.assertNotIn("solveMs", screen)
        self.assertEqual(expand["solveMs"], 150)
        self.assertNotIn("next", expand)

    def test_invalid_progress_rejected_even_on_cold_start(self):
        initial = scheduling_progress([], released_at_ms=0)
        for progress in ([], {}, {"rounds": 1, "sumMs": 100}, {**initial, "sumMs": 1},
                         {**initial, "rounds": -1}, {**initial, "rounds": True},
                         {**initial, "sumMs": 0.5}, {**initial, "releasedAtMs": 2**53},
                         {**initial, "extra": 1}):
            with self.subTest(progress=progress), self.assertRaises(ValueError):
                predict_workload([], progress=progress, **self.request)
        for durations in ([False], [-1], [2**52, 2**52]):
            with self.subTest(durations=durations), self.assertRaises(ValueError):
                scheduling_progress(durations, released_at_ms=0)

    def test_expansion_rate_excludes_final_batches_and_unknown_edges(self):
        rows = [self.skipped, self.final, self.expanded]
        hint = predict_workload(rows, **self.request)
        self.assertEqual(hint["solveMs"], 155)
        self.assertEqual(hint["next"], {"gapMs": 0, "workMs": 300, "probability": 0.5})
        self.assertEqual(predict_workload(rows, statistic="mean", **self.request)["solveMs"], 602)
        self.assertNotIn("next", predict_workload(rows, terminal=True, **self.request))
        self.assertNotIn("next", predict_workload([self.skipped], **self.request))

    def test_known_next_run_counts_are_conditional(self):
        hint = predict_workload([self.expanded, self.skipped], next_runs=(2, 5), **self.request)
        self.assertEqual(hint["next"], {"gapMs": 0, "workMs": 320, "probability": 0.5})
        no_verify = SchedulingObservation(0, 1200, (100,), (), True, 10, 500)
        self.assertNotIn("next", predict_workload([no_verify], next_runs=(3, 3), **self.request))
        hint = predict_workload([no_verify], next_runs=(3, 0), **self.request)
        self.assertNotIn("verifyMs", hint)
        self.assertEqual(hint["next"]["workMs"], 300)

    def test_temporal_diagnostics_with_overlapping_batches(self):
        rows = [self.expanded, self.skipped, self.final,
                SchedulingObservation(1700, 2400, (100,), (), True, 50, 200),
                SchedulingObservation(2100, 2900, (100,), (), True, 100, 400)]
        self.assertEqual(prediction_errors(reversed(rows)), {
            "edges": 3, "successors": 2, "brier": 0.5, "gapMaeMs": 75, "workWape": 1 / 3,
        })

    def test_no_positive_history_scores_only_probability(self):
        rows = [self.skipped, SchedulingObservation(1800, 2500, (100,), (), True, 20, 200)]
        self.assertEqual(prediction_errors(rows), {
            "edges": 1, "successors": 0, "brier": 1, "gapMaeMs": None, "workWape": None,
        })
        self.assertIsNone(prediction_errors([])["brier"])

    def test_cannot_send_invalid_hints(self):
        for changes in (dict(batch=""), dict(chain="a" * 65), dict(chain="../run"),
                        dict(statistic="min"), dict(terminal=True, next_runs=(1, 2)),
                        dict(next_runs=(0, 0)), dict(next_runs=(2**52, 1)), dict(as_of_ms=True)):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                predict_workload([self.expanded], **{**self.request, **changes})

    def test_bad_measurements_and_ambiguous_edges(self):
        for changes in (dict(known_ms=0), dict(solve_ms=[]), dict(solve_ms=[False]),
                        dict(solve_ms=[0]), dict(verify_ms=[1.5]), dict(continued=True),
                        dict(continued=True, gap_ms=-1, work_ms=1),
                        dict(continued=False, gap_ms=0), dict(work_ms=500), dict(continued=1)):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                SchedulingObservation(**{"issued_ms": 0, "known_ms": 1, "solve_ms": (1,), **changes})


class TimelineTests(unittest.TestCase):
    def setUp(self):
        self.job = {"endedAt": "1970-01-01T00:00:01Z", "runs": [
            {"runId": "a", "phase": "solve", "trials": ["t1", "t2"], "at": {
                "leased": "1970-01-01T00:00:00.100Z", "ended": "1970-01-01T00:00:00.500Z",
                "released": "1970-01-01T00:00:00.600Z"}},
            {"runId": "b", "phase": "verify", "at": {
                "leased": "1970-01-01T00:00:00.550Z",
                "released": "1970-01-01T08:00:00.950+08:00"}},
        ]}
        self.params = dict(issued_ms=0, known_ms=1000)

    def test_shared_solve_once_and_include_cleanup(self):
        extra = {**self.job, "runs": [{**self.job["runs"][0], "runId": "c"}]}
        row = SchedulingObservation.from_timelines([self.job, extra], **self.params)
        self.assertEqual(row.solve_ms, (500, 500))
        self.assertEqual(row.verify_ms, (400,))

    def test_reject_duplicate_or_incomplete_jobs(self):
        for jobs in ([self.job, self.job], [{**self.job, "endedAt": None}], []):
            with self.subTest(jobs=jobs), self.assertRaises(ValueError):
                SchedulingObservation.from_timelines(jobs, **self.params)

    def test_reject_unreleased_or_invalid_lease(self):
        for value in (None, "1970-01-01T00:00:00Z", "1970-01-01T00:00:02Z", "1970-01-01T00:00:01"):
            self.job["runs"][0]["at"]["released"] = value
            with self.subTest(value=value), self.assertRaises(ValueError):
                SchedulingObservation.from_timelines([self.job], **self.params)


if __name__ == "__main__":
    unittest.main()
