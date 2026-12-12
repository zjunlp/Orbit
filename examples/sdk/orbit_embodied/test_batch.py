"""Explicit synthetic episodes validate ordering, cancellation and sealed-prefix behavior."""

import copy
import json
from pathlib import Path
import signal
import unittest
from unittest.mock import patch

from orbit_embodied import digest, run_episode, verify_episode
from orbit_embodied.batch import run_batch
from orbit_embodied.driver import SampleRejected
from orbit_embodied import test_core as synthetic
from orbit_embodied.test_core import SyntheticBenchmark, SyntheticPolicy


class BatchTests(unittest.TestCase):
    def setUp(self):
        self.core = synthetic.CoreTests()
        self.core.setUp()
        self.output = Path(self.core.temporary.name) / "batch"
        members, episodes = [], []
        for index in range(3):
            content = {key: value for key, value in self.core.sample.items() if key != "sampleId"}
            content["initialStateId"] = str(index)
            sample = {**content, "sampleId": digest(content)}
            members.append({"trialId": "trial." + str(index), "sampleRef": sample["sampleId"],
                            "episodeId": "trial." + str(index) + ".attempt"})
            episodes.append({"trialId": members[-1]["trialId"], "episodeId": members[-1]["episodeId"], "sample": sample})
        content = {"version": 1, "id": "batch", "attemptId": "attempt", "method": "synthetic",
                   "randomness": "service", "members": members}
        self.plan = {**content, "digest": digest(content)}
        self.episodes = [{**request, "batch": {"plan": self.plan, "index": index}}
                         for index, request in enumerate(episodes)]

    def tearDown(self):
        self.core.tearDown()

    def execute(self, request, directory, cancelled, *, invalid=False, benchmark=None):
        identity = {"execution": {"runId": "run", "trialId": request["trialId"]},
                    "batch": request["batch"], "reference": {}, "policy": {}, "implementationDigest": "synthetic"}
        return run_episode(benchmark or SyntheticBenchmark(success_at=2), SyntheticPolicy(invalid=invalid),
                           request["sample"], self.core.binding, directory, request["episodeId"], identity,
                           cancelled=cancelled, seal_before_media=True)

    def expected(self, index):
        request = self.episodes[index]
        return {"sample": request["sample"], "binding": self.core.binding, "reference": {}, "policy": {},
                "solveImplementationDigest": "synthetic", "executionTrialId": request["trialId"],
                "solveRunId": "run", "evidenceVersion": 3, "batch": request["batch"]}

    def verify(self, index, expected=None):
        request = self.episodes[index]
        return verify_episode(self.output / "episodes" / request["episodeId"],
                              request["sample"]["sampleId"], request["episodeId"], expected or self.expected(index))

    def test_ordered_members_keep_independent_state_and_frozen_attempts(self):
        visited = []
        def execute(request, directory, cancelled):
            visited.append(request["sample"]["initialStateId"])
            return self.execute(request, directory, cancelled)
        run_batch(self.plan, self.episodes, self.output, execute)
        self.assertEqual(visited, ["0", "1", "2"])
        self.assertFalse(json.loads((self.output / "batch-result.json").read_text())["cancelled"])
        self.assertEqual([self.verify(index)["steps"] for index in range(3)], [2, 2, 2])
        changed = copy.deepcopy(self.expected(1))
        changed["batch"]["plan"]["attemptId"] = "different"
        with self.assertRaisesRegex(ValueError, "batch"):
            self.verify(1, changed)

    def test_later_invalid_episode_preserves_completed_prefix_and_stops(self):
        def execute(request, directory, cancelled):
            return self.execute(request, directory, cancelled, invalid=request["batch"]["index"] == 1)
        with self.assertRaisesRegex(RuntimeError, "invalid episode"):
            run_batch(self.plan, self.episodes, self.output, execute)
        self.assertTrue(self.verify(0)["valid"])
        invalid = self.verify(1)
        self.assertFalse(invalid["valid"])
        self.assertEqual(invalid["failure"], "policy_act")
        summary = json.loads((self.output / "batch-result.json").read_text())
        self.assertFalse(summary["cancelled"])
        self.assertEqual(summary["states"], ["completed", "invalid", "not_started"])

    def test_expert_rejection_preserves_sample_and_continues(self):
        class RejectedBenchmark(SyntheticBenchmark):
            def reset(self, _sample):
                raise SampleRejected("synthetic expert rejection")

        def execute(request, directory, cancelled):
            benchmark = RejectedBenchmark() if request["batch"]["index"] == 1 else None
            return self.execute(request, directory, cancelled, benchmark=benchmark)

        run_batch(self.plan, self.episodes, self.output, execute)
        summary = json.loads((self.output / "batch-result.json").read_text())
        self.assertEqual(summary["states"], ["completed", "invalid", "completed"])
        self.assertTrue(self.verify(0)["valid"])
        rejected = self.verify(1)
        self.assertEqual(rejected["failure"], "sample_rejected")
        self.assertFalse(rejected["valid"])
        self.assertEqual(rejected["steps"], 0)
        self.assertTrue(self.verify(2)["valid"])

    def test_unexpected_reset_error_still_stops_the_batch(self):
        class BrokenBenchmark(SyntheticBenchmark):
            def reset(self, _sample):
                raise RuntimeError("synthetic reset error")

        def execute(request, directory, cancelled):
            benchmark = BrokenBenchmark() if request["batch"]["index"] == 1 else None
            return self.execute(request, directory, cancelled, benchmark=benchmark)

        with self.assertRaisesRegex(RuntimeError, "invalid episode"):
            run_batch(self.plan, self.episodes, self.output, execute)
        summary = json.loads((self.output / "batch-result.json").read_text())
        self.assertEqual(summary["states"], ["completed", "invalid", "not_started"])
        self.assertEqual(self.verify(1)["failure"], "reset_failed")

    def test_cancel_stops_current_and_unstarted_episodes_without_sealing_them(self):
        def execute(request, directory, cancelled):
            if request["batch"]["index"] == 1:
                signal.raise_signal(signal.SIGTERM)
            return self.execute(request, directory, cancelled)
        run_batch(self.plan, self.episodes, self.output, execute)
        self.assertTrue(self.verify(0)["valid"])
        self.assertFalse((self.output / "episodes" / self.episodes[1]["episodeId"] / "evidence-manifest.json").exists())
        summary = json.loads((self.output / "batch-result.json").read_text())
        self.assertEqual(summary["states"], ["completed", "interrupted", "not_started"])
        self.assertTrue(summary["cancelled"])

    def test_cancel_before_sealing_interrupts_only_current_member(self):
        class Interruptible(SyntheticBenchmark):
            def step(self, action):
                outcome = super().step(action)
                if outcome.terminated:
                    reached("step")
                return outcome

            def result(self):
                reached("result")
                return super().result()

            def finalize_evidence(self):
                reached("finalize")

        def reached(stage):
            events.append(stage)
            if stage == interrupt_at:
                signal.raise_signal(signal.SIGTERM)

        def execute(request, directory, cancelled):
            current = benchmark if request["batch"]["index"] == 1 else None
            return self.execute(request, directory, cancelled, benchmark=current)

        stages = ["step", "result", "finalize"]
        for index, interrupt_at in enumerate(stages):
            with self.subTest(interrupt_at=interrupt_at):
                self.output = Path(self.core.temporary.name) / interrupt_at
                events = []
                benchmark = Interruptible(success_at=2)
                run_batch(self.plan, self.episodes, self.output, execute)
                summary = json.loads((self.output / "batch-result.json").read_text())
                self.assertTrue(summary["cancelled"])
                self.assertEqual(summary["states"], ["completed", "interrupted", "not_started"])
                self.assertEqual(events, stages[:index + 1])
                self.assertTrue(benchmark.closed)
                self.assertTrue(self.verify(0)["success"])
                episode = self.output / "episodes" / self.episodes[1]["episodeId"]
                self.assertFalse((episode / "evidence-manifest.json").exists())
                self.assertFalse((episode / "native-result.json").exists())

    def test_cancel_while_writing_manifest_does_not_publish_a_result(self):
        dump = json.dump

        def interrupt_manifest(value, stream, **kwargs):
            dump(value, stream, **kwargs)
            if Path(stream.name).name == "evidence-manifest.json.partial":
                signal.raise_signal(signal.SIGTERM)

        with patch("orbit_embodied.evidence.json.dump", interrupt_manifest):
            run_batch(self.plan, self.episodes, self.output, self.execute)
        summary = json.loads((self.output / "batch-result.json").read_text())
        self.assertTrue(summary["cancelled"])
        self.assertEqual(summary["states"], ["interrupted", "not_started", "not_started"])
        episode = self.output / "episodes" / self.episodes[0]["episodeId"]
        self.assertFalse((episode / "evidence-manifest.json").exists())
        self.assertFalse((episode / "evidence-manifest.json.partial").exists())
        self.assertFalse((episode / "native-result.json").exists())

    def test_cancel_after_sealing_keeps_the_completed_member(self):
        class CancelDuringVideoClose(SyntheticBenchmark):
            def finish_video(self):
                signal.raise_signal(signal.SIGTERM)

        def execute(request, directory, cancelled):
            return self.execute(request, directory, cancelled, benchmark=CancelDuringVideoClose(success_at=2))

        run_batch(self.plan, self.episodes, self.output, execute)
        summary = json.loads((self.output / "batch-result.json").read_text())
        self.assertTrue(summary["cancelled"])
        self.assertEqual(summary["states"], ["completed", "not_started", "not_started"])
        self.assertTrue(self.verify(0)["success"])

    def test_result_is_sealed_before_optional_video_and_remains_unchanged_on_media_failure(self):
        test = self
        class OptionalMedia(SyntheticBenchmark):
            def start_video(self, _directory):
                return {"path": "video.mp4", "camera": "front_rgb", "fps": 20}

            def record_frame(self, _observation):
                pass

            def finish_video(self):
                test.assertTrue(test.verify(0)["valid"])
                raise RuntimeError("synthetic optional encoder failure")
        request = self.episodes[0]
        directory = self.output / "episodes" / request["episodeId"]
        result = self.execute(request, directory, lambda: False, benchmark=OptionalMedia(success_at=2))
        self.assertEqual(result, self.verify(0))
        self.assertTrue((directory / "media-status.json").exists())
        self.assertFalse((directory / "recording.json").exists())

    def test_completed_recording_is_published_separately_from_scoring_evidence(self):
        class OptionalMedia(SyntheticBenchmark):
            def start_video(self, directory):
                self.directory = directory
                return {"path": "video.mp4", "camera": "right_rgb", "fps": 20}

            def record_frame(self, _observation):
                pass

            def finish_video(self):
                (self.directory / "video.mp4").write_bytes(b"synthetic finalized video")

        request = self.episodes[0]
        directory = self.output / "episodes" / request["episodeId"]
        result = self.execute(request, directory, lambda: False, benchmark=OptionalMedia(success_at=2))
        self.assertEqual(json.loads((directory / "recording.json").read_text()),
                         {"version": 1, "path": "video.mp4", "camera": "right_rgb", "fps": 20, "frames": 2})
        (directory / "recording.json").unlink()
        self.assertEqual(result, self.verify(0))

    def test_evidence_finalizer_failure_is_invalid_and_preserves_an_earlier_failure(self):
        class BrokenFinalizer(SyntheticBenchmark):
            def finalize_evidence(self):
                raise OSError("synthetic recorder close failed")
        request = self.episodes[0]
        for invalid, expected_failure in ((False, "scorer_error"), (True, "policy_act")):
            with self.subTest(invalid=invalid):
                directory = self.output / str(invalid)
                result = self.execute(request, directory, lambda: False, invalid=invalid,
                                      benchmark=BrokenFinalizer(success_at=2))
                self.assertFalse(result["valid"])
                self.assertEqual(result["failure"], expected_failure)
                self.assertIn("evidence finalization: synthetic recorder close failed", result["issues"])
                self.assertEqual(result, verify_episode(directory, request["sample"]["sampleId"],
                                                        request["episodeId"], self.expected(0)))

    def test_cancelled_episode_does_not_finalize_or_seal_evidence(self):
        test = self
        class Unfinished(SyntheticBenchmark):
            def finalize_evidence(self):
                test.fail("cancelled evidence must not be finalized")
        def execute(request, directory, cancelled):
            signal.raise_signal(signal.SIGTERM)
            return self.execute(request, directory, cancelled, benchmark=Unfinished())
        run_batch(self.plan, self.episodes, self.output, execute)
        self.assertFalse((self.output / "episodes" / self.episodes[0]["episodeId"] / "evidence-manifest.json").exists())

    def test_changed_or_reordered_plan_is_rejected_before_any_episode(self):
        changed = copy.deepcopy(self.episodes)
        changed.reverse()
        with self.assertRaisesRegex(ValueError, "membership"):
            run_batch(self.plan, changed, self.output, lambda *_: self.fail("must not execute"))
        self.assertFalse(self.output.exists())
