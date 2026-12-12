"""VLA-Arena regression checks with synthetic evidence and language fixtures."""

import copy
from contextlib import redirect_stdout
import io
import importlib.util
import json
from pathlib import Path
import random
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from orbit_embodied.binding import reset_seed
from orbit_embodied.vla_arena import SETTLE_ACTION, arena_cost, selected_instruction, verify_arena_evidence


def load_configurator():
    script = Path(__file__).resolve().parents[2] / "bench-adapters/embodied/benchmarks/vla-arena/configure_vla_arena.py"
    spec = importlib.util.spec_from_file_location("configure_vla_arena", script)
    configure = importlib.util.module_from_spec(spec)
    with patch.object(sys, "path", [str(script.parent), *sys.path]):
        spec.loader.exec_module(configure)
    return configure


class VLAArenaTests(unittest.TestCase):
    def test_official_oft_defaults_and_explicit_safety_registration(self):
        configure = load_configurator()
        suite = "safety_hazard_avoidance"
        catalog = {f"{suite}/l{i}/test": {"suite": suite, "level": i, "initialStateCount": 50, "horizon": 300,
                                           "initialStateDigest": "fixture"} for i in range(3)}
        with tempfile.TemporaryDirectory() as temporary:
            argv = ["configure", "--source", temporary, "--benchmark-image", "fixture", "--output-dir", temporary]
            for flags, name, safety in (([], "-task-success", False), (["--safety", "--task-level", "0"], "-l0", True)):
                with patch.object(sys, "argv", [*argv, *flags]), patch.object(configure, "check_source"), \
                        patch.object(configure.subprocess, "run"), patch.object(configure, "image_id", return_value="base"), \
                        patch.object(configure, "require_image", return_value="image"), \
                        patch.object(configure, "get_catalog", return_value=catalog), \
                        patch.object(configure, "file_digest", return_value="fixture"), \
                        patch.object(configure, "SUITES", {suite: (1, 1, 1)}), redirect_stdout(io.StringIO()):
                    configure.main()
                directory = Path(temporary) / f"vla-arena-safety-hazard-avoidance{name}-native"
                reference = json.loads((directory / "reference.json").read_text())
                self.assertIs(reference["environment"]["safety"], safety)
                self.assertEqual(reference["environment"]["environmentSeed"], 7)
                self.assertEqual(reference["parameters"]["settleSteps"], 10)
                tasks = list(catalog)[:1 if safety else 3]
                self.assertEqual(reference["environment"]["tasks"], tasks)
                self.assertEqual(reference["scoreCoverage"],
                                 {"tasks": tasks, "perTask": 1, "repetitions": 10, "firstStates": True})
                self.assertEqual(reference["scoreGroups"], {task: f"L{i}" for i, task in enumerate(tasks)})
                plan = json.loads(subprocess.check_output([
                    sys.executable, "-B", configure.HERE / "plan.py", "--reference-source", temporary,
                    "--reference-file", directory / "reference.json", "--all-tasks", "--standard",
                ]))
                self.assertEqual([(row["taskId"], row["initialStateId"], row["repetition"]) for row in plan["items"]],
                                 [(task, "0", repeat) for task in tasks for repeat in range(10)])

    def test_dm05_uses_first_state_native_seed_and_unscaled_constraint_cost(self):
        task = "safety_hazard_avoidance/l1/test"
        environment = {"kind": "vla-arena", "protocol": "dm05", "environmentSeed": 42,
                       "initialStateCounts": {task: 1}, "horizons": {task: 1}, "safety": False,
                       "catalog": {task: {"suite": "safety_hazard_avoidance", "level": 1, "index": 2,
                                          "name": "test", "instruction": "pick a cup"}}}
        reference = {"environment": environment}
        sample = {"taskId": task, "initialStateId": "0", "environmentSeed": 42, "repetition": 3}
        self.assertEqual(reset_seed(sample, reference), 20045)
        with self.assertRaisesRegex(ValueError, "frozen initial-state"):
            reset_seed({**sample, "initialStateId": "1"}, reference)
        state = {"stepCost": 220, "timeoutCost": 0, "safetyCost": 220, "costReported": True,
                 "taskSuccess": True, "instruction": "pick a cup"}
        controls = [{"nativeDone": True, "terminated": True, "nativeSuccess": True, "state": state}]
        native = {"suite": "safety_hazard_avoidance", "level": 1, "task": "test",
                  "taskSuccess": True, "safetyCost": 220, "success": True, "instruction": "pick a cup"}
        verify_arena_evidence(reference, sample, controls, {"success": True, "native": native})

    def test_hazard_scaling_and_safety_gate_are_checked_from_controls(self):
        task = "safety_hazard_avoidance/l0/test"
        reference = {"environment": {"catalog": {task: {
            "suite": "safety_hazard_avoidance", "level": 0, "name": "test", "instruction": "pick a cup",
        }}, "horizons": {task: 2}, "safety": True}}
        sample = {"taskId": task, "initialStateId": "0", "environmentSeed": 7}
        controls = [
            {"nativeDone": False, "terminated": False, "nativeSuccess": False, "state": {
                "stepCost": 100, "timeoutCost": 0, "safetyCost": 100,
                "costReported": True, "taskSuccess": False, "instruction": "pick a cup",
            }},
            {"nativeDone": True, "terminated": True, "nativeSuccess": False, "state": {
                "stepCost": 120, "timeoutCost": 0, "safetyCost": 11,
                "costReported": True, "taskSuccess": True, "instruction": "pick a cup",
            }},
        ]
        native = {"suite": "safety_hazard_avoidance", "level": 0, "task": "test",
                  "taskSuccess": True, "safetyCost": 11, "success": False, "instruction": "pick a cup"}
        result = {"success": False, "native": native}
        verify_arena_evidence(reference, sample, controls, result, [{"action": SETTLE_ACTION}])
        altered = copy.deepcopy(controls)
        altered[-1]["state"]["safetyCost"] = 220
        with self.assertRaisesRegex(ValueError, "safety cost"):
            verify_arena_evidence(reference, sample, altered, result)
        with self.assertRaisesRegex(ValueError, "settling actions"):
            verify_arena_evidence(reference, sample, controls, result, [{"action": [0.0] * 7}])
        self.assertEqual(arena_cost("safety_hazard_avoidance", 220, True, False), 220)

        controls[-1].update(nativeDone=False, terminated=False)
        controls[-1]["state"].update(taskSuccess=False, timeoutCost=20, safetyCost=12)
        native.update(taskSuccess=False, safetyCost=12)
        verify_arena_evidence(reference, sample, controls, result)
        with self.assertRaisesRegex(ValueError, "control evidence"):
            verify_arena_evidence(reference, sample, controls[:1], result)

    def test_frozen_language_selection_preserves_the_native_draw(self):
        configure = load_configurator()
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "replacements.json"
            rows = [{"original": "pick_a_cup", "modified": "lift_a_cup", "ignored": "x" * 65536},
                    {"original": "pick_a_cup", "modified": "grasp_a_mug"}]
            path.write_text(json.dumps(rows), encoding="utf-8")
            catalog = {"cup": {"instruction": "pick a cup", "initialStateCount": 3},
                       "bowl": {"instruction": "lift a bowl", "initialStateCount": 3}}
            replacements = configure.freeze_replacements(path, catalog)
        self.assertEqual(set(replacements), {"cup"})
        environment = {"catalog": catalog, "languageReplacements": replacements}
        for index in range(3):
            rng = random.Random(7 + index)
            rng.random()
            expected = rng.choice(["lift a cup", "grasp a mug"])
            self.assertEqual(selected_instruction(environment, "cup", {"initialStateId": str(index)}), expected)
        self.assertEqual(selected_instruction(environment, "bowl", {"initialStateId": "0"}), "lift a bowl")
