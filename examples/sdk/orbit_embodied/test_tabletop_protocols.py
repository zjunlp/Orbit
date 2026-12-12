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
