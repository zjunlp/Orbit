"""Synthetic inputs for the CALVIN sequence and Meta-World registration protocols."""

import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from orbit_embodied.binding import reset_seed, resolve_binding
from orbit_embodied.evidence import verify_calvin_sequence

BENCHMARKS = Path(__file__).resolve().parents[2] / "bench-adapters/embodied/benchmarks"
sys.path[:0] = [str(BENCHMARKS / name) for name in ("calvin", "tabletop")]
import configure_calvin
import configure_tabletop


class TabletopProtocolTests(unittest.TestCase):
    def test_calvin_native_chain_timeout_differs_from_rlinf(self):
        tasks = ["one", "two", "three", "four", "five"]
        catalog = {"sequences": [[0, tasks]], "instructions": {name: name for name in tasks}}
        with patch.object(configure_calvin, "file_digest", return_value="fixture"):
            original, rlinf = [configure_calvin.reference_for(recipe, "abc-d", catalog, Path("."))
                               for recipe in ("upstream", "rlinf")]
        self.assertEqual(original["environment"]["horizon"], 1800)
        self.assertEqual(rlinf["environment"]["horizon"], 2400)
        self.assertNotEqual(original["id"], rlinf["id"])
        self.assertEqual(original["scoreCoverage"]["perTask"], 1000)
        sample = {"initialStateId": "0", "environmentSeed": 0}
        initial = {"instruction": "one", "completedSubtasks": 0}
        row = {"chunkIndex": 0, "reward": 0, "nativeSuccess": False, "terminated": False, "state": initial}
        result = {"native": {"sequence": tasks, "completedSubtasks": 0}, "success": False}
        controls = [row] * 359 + [{**row, "terminated": True}]
        verify_calvin_sequence(original, sample, controls, result, initial)
        with self.assertRaisesRegex(ValueError, "stopping"):
            verify_calvin_sequence(rlinf, sample, controls, result, initial)
        with self.assertRaisesRegex(ValueError, "stopping"):
            verify_calvin_sequence(original, sample, [row] + controls, result, initial)

    def test_mt50_uses_one_native_suite_seed_and_50_episodes_per_task(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(configure_tabletop.subprocess, "run"), \
                patch.object(configure_tabletop, "file_digest", return_value="fixture"):
            source = Path(directory)
            config = source / configure_tabletop.METAWORLD_CONFIG
            config.parent.mkdir(parents=True)
            config.write_text(json.dumps({"TASK_DESCRIPTIONS": {str(i): "synthetic" for i in range(50)}}))
            state, visual, rlinf = [configure_tabletop.reference_for("metaworld", source, None, recipe)
                                    for recipe in ("mt50", "mt50-visual", "rlinf")]
        for ref in (state, visual):
            resolve_binding(ref["benchmarkProfile"], ref["policyProfile"], ref["observationMap"])
            self.assertEqual(ref["environment"]["horizon"], 500)
            self.assertEqual(ref["parameters"]["settleSteps"], 0)
            self.assertEqual(sum(ref["environment"]["initialStateCounts"].values()), 2500)
            self.assertEqual(ref["scoreUnit"], "task")
            sample = {"initialStateId": "49", "environmentSeed": 0, "taskId": "0"}
            self.assertEqual(reset_seed(sample, ref), 0)
            with self.assertRaises(ValueError):
                reset_seed({**sample, "initialStateId": "50"}, ref)
        self.assertEqual(state["benchmarkProfile"]["observations"]["state"]["shape"], [89])
        self.assertEqual(visual["policyProfile"], rlinf["policyProfile"])
        self.assertEqual(rlinf["parameters"]["settleSteps"], 15)
        self.assertEqual(rlinf["environment"]["horizon"], 160)
