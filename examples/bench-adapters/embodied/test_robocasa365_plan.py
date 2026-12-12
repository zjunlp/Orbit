"""Exercise the host planner with synthetic registrations and the SDK's actual reset rules."""

from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from plan import main as plan_main
from orbit_embodied.binding import digest, reset_seed, seed_asset


class RoboCasa365PlanTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "reference.json"
        self.tasks = [f"robocasa/Task{i}" for i in range(50)]
        self.environment = {"kind": "robocasa365", "tasks": self.tasks}
        self.reference = {"id": "synthetic-target50/1", "environment": self.environment}

    def invoke(self, *args):
        self.path.write_text(json.dumps(self.reference))
        argv = ["plan.py", "--reference-source", str(self.path.parent), "--reference-file", str(self.path), *args]
        with patch.object(sys, "argv", argv):
            plan_main()

    def plan(self, *args):
        with redirect_stdout(StringIO()) as output:
            self.invoke(*args)
        result = json.loads(output.getvalue())
        self.assertEqual(result["digest"], digest(result["items"]))
        return result["items"]

    def assert_rejected(self, message, *args):
        with redirect_stdout(StringIO()) as output, redirect_stderr(StringIO()) as errors:
            with self.assertRaises((ValueError, SystemExit)) as failure:
                self.invoke(*args)
        self.assertEqual(output.getvalue(), "")
        self.assertIn(message, errors.getvalue() + str(failure.exception))

    def test_target50_expands_in_catalog_order_with_independent_resets(self):
        items = self.plan("--all-tasks", "--all-initial-states")
        self.assertEqual(len(items), 2500)
        self.assertEqual(len({item["sampleId"] for item in items}), 2500)
        for index, task in enumerate(self.tasks):
            trials = items[index * 50:(index + 1) * 50]
            self.assertEqual({trial["taskId"] for trial in trials}, {task})
            self.assertEqual({trial["initialStateDigest"] for trial in trials}, {seed_asset(self.reference, task)})
            self.assertEqual([trial["initialStateId"] for trial in trials], list(map(str, range(50))))
            self.assertEqual([reset_seed(trial, self.reference) for trial in trials], list(range(7, 57)))
            self.assertEqual({(trial["repetition"], trial["policySeed"]) for trial in trials}, {(0, 0)})

    def test_generated_resets_preserve_diffusion_default_and_uint32_boundary(self):
        self.environment["protocol"] = "diffusion-policy"
        self.reference["parameters"] = {"environmentSeed": 1111111}
        args = ["--task", self.tasks[0], "--all-initial-states"]
        self.assertEqual(reset_seed(self.plan(*args)[-1], self.reference), 1111111 + 49)
        maximum = self.plan(*args, "--environment-seed", str(2 ** 32 - 50))
        self.assertEqual(reset_seed(maximum[-1], self.reference), 2 ** 32 - 1)
        self.assert_rejected("unsigned 32-bit", *args, "--environment-seed", str(2 ** 32 - 49))

    def test_explicit_development_resets_allow_larger_indices_and_repeats(self):
        args = ["--task", self.tasks[0], "--initial-state", "50"]
        first, repeat = self.plan(*args, "--repetitions", "2")
        self.assertEqual([first["repetition"], repeat["repetition"]], [0, 1])
        self.assertNotEqual(first["sampleId"], repeat["sampleId"])
        self.assertEqual([reset_seed(item, self.reference) for item in (first, repeat)], [57, 57])
        self.assert_rejected("initial-state index", *args, "--initial-state", "-1")

    def test_rejects_standard_repetitions_and_invalid_selections(self):
        task = ["--task", self.tasks[0]]
        self.assert_rejected("--repetitions 1", *task, "--all-initial-states", "--repetitions", "50")
        self.assert_rejected("unknown RoboCasa365 task", "--task", "unknown", "--all-initial-states")
        self.assert_rejected("task only once", *task, *task, "--all-initial-states")
        self.assert_rejected("initial state only once", *task, "--initial-state", "1", "--initial-state", "1")

    def test_fixed_xiaomi_recipe_keeps_its_task_offset_and_limit(self):
        self.environment.update(protocol="xiaomi-robotics-1", environmentSeed=7,
                                initialStateCounts=dict.fromkeys(self.tasks, 50),
                                taskIndexes={task: i for i, task in enumerate(self.tasks)})
        args = ["--task", self.tasks[1]]
        items = self.plan(*args, "--all-initial-states")
        self.assertEqual([reset_seed(item, self.reference) for item in items], list(range(57, 107)))
        self.assert_rejected("initial-state index", *args, "--initial-state", "50")

    def test_other_generated_environments_still_require_a_fixed_catalog(self):
        self.environment["kind"] = "metaworld"
        self.assert_rejected("fixed native catalog", "--all-tasks", "--all-initial-states")


if __name__ == "__main__":
    unittest.main()
