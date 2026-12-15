"""Explicit fixtures and the real check program; no Docker, no model."""
import gzip
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

import adapter

PROBLEM = {"task_id": "HumanEval/0", "prompt": "def add(a, b):\n    \"\"\"Add.\"\"\"\n", "entry_point": "add",
           "canonical_solution": "    return a + b\n",
           "test": "def check(f):\n    assert f(1, 2) == 3\n"}


class Tests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        raw = gzip.compress(json.dumps(PROBLEM).encode() + b"\n")
        (self.root / adapter.DATA).write_bytes(raw)
        patch = mock.patch.object(adapter, "DATA_SHA256", hashlib.sha256(raw).hexdigest())
        patch.start()
        self.addCleanup(patch.stop)
        self.req = {"benchmark": {"path": str(self.root), "config": {}},
                    "trial": {"task": "HumanEval/0", "seed": 1, "method": {"name": "o", "agent": "oracle"},
                              "staging": str(self.root / "st")}}

    def run_check(self, completion, timeout="3"):
        out = self.root / "out"
        out.mkdir(exist_ok=True)
        (self.root / "c.json").write_text(json.dumps({"task_id": "HumanEval/0", "completion": completion}))
        (self.root / "p.json").write_text(json.dumps(PROBLEM))
        subprocess.run([sys.executable, str(adapter.HERE / "check.py"), str(self.root / "p.json"),
                        str(self.root / "c.json"), timeout], env={**os.environ, "ORBIT_OUTPUT": str(out)}, check=True)
        return json.loads((out / "result.json").read_text())["result"]

    def test_hidden_tests_and_solution_stay_out_of_the_subjects_view(self):
        self.req["trial"]["method"] = {"name": "e", "agent": "empty"}
        adapter.solve(self.req)
        seen = json.loads((self.root / "st/solve/problem.json").read_text())
        self.assertEqual(set(seen), {"task_id", "prompt"})

    def test_upstream_check_program(self):
        self.assertEqual(self.run_check("    return a + b\n"), "passed")
        self.assertTrue(self.run_check("").startswith("failed"))
        self.assertEqual(self.run_check("    while True: pass\n"), "timed out")

    def test_score_reads_the_check_and_refuses_a_foreign_result(self):
        v = self.root / "v"
        v.mkdir()
        (v / "result.json").write_text(json.dumps({"task_id": "HumanEval/0", "result": "passed"}))
        self.req.update(solve={"output": str(self.root)}, verify={"output": str(v)})
        self.assertEqual((adapter.score(self.req)["score"], adapter.score(self.req)["invalid"]), (1.0, False))
        self.assertEqual(adapter.score(self.req)["review"]["items"][0]["score"], 1)
        (v / "result.json").write_text(json.dumps({"task_id": "HumanEval/0", "result": "failed: AssertionError"}))
        item = adapter.score(self.req)["review"]["items"][0]
        self.assertEqual((item["score"], item["maxScore"], item["reasoning"]), (0, 1, "AssertionError"))
        (v / "result.json").write_text(json.dumps({"task_id": "HumanEval/0", "result": "timed out"}))
        self.assertEqual(adapter.score(self.req)["review"]["items"][0]["reasoning"], "timed out")
        (v / "result.json").write_text(json.dumps({"task_id": "HumanEval/9", "result": "passed"}))
        self.assertEqual(adapter.score(self.req)["failure"], "scorer_error")

    def as_candidate(self):
        self.req["benchmark"]["config"]["variant"] = "text"
        self.req["trial"]["method"] = {"agent": "external", "candidate": {"inputKind": "text"}}
        self.req["solve"] = {"output": str(self.root)}
        self.req["verify"] = {"output": str(self.root / "verified")}

    def test_source_candidates_require_a_distinct_registration(self):
        model = adapter.tasks(self.req)
        files = [Path(p) for p in model["contentFiles"]["shared"]]
        self.assertTrue(all(p.is_absolute() and p.is_file() for p in files))
        self.assertIn(self.root / adapter.DATA, files)
        self.assertIn(adapter.HERE / "check.py", files)
        self.assertNotIn("candidateProtocol", model["capabilities"])
        self.assertNotIn("public", model["tasks"][0])
        self.as_candidate()
        catalog = adapter.tasks(self.req)
        self.assertEqual(catalog["capabilities"]["identity"]["variant"], "text")
        self.assertEqual(catalog["capabilities"]["candidateInputKind"], "text")
        self.assertTrue(catalog["capabilities"]["candidateRequired"])
        self.assertEqual(catalog["official"]["metric"], "pass")
        self.assertEqual(catalog["official"]["unit"], "task")
        self.assertEqual(catalog["tasks"][0]["public"], {"prompt": PROBLEM["prompt"]})
        solve = adapter.solve(self.req)["spec"]
        self.assertEqual(solve["agentTask"]["input"], {
            "kind": "text", "questions": [{"id": "HumanEval/0", "prompt": PROBLEM["prompt"]}]})
        self.assertNotIn("mounts", solve)
        self.assertNotIn("canonical_solution", json.dumps(solve))
        self.req["benchmark"]["config"].clear()
        self.assertEqual(model, adapter.tasks(self.req))
        with self.assertRaisesRegex(ValueError, "variant=text"):
            adapter.solve(self.req)
        self.req["benchmark"]["config"]["variant"] = "text"
        self.req["trial"]["method"] = {"agent": "external", "config": {"model": "model", "baseUrl": "example"}}
        with self.assertRaisesRegex(ValueError, "source candidate"):
            adapter.solve(self.req)
        self.req["benchmark"]["config"]["variant"] = "other"
        with self.assertRaisesRegex(ValueError, "variant"):
            adapter.tasks(self.req)

    def verify_candidate(self):
        spec = adapter.verify(self.req)["spec"]
        self.assertFalse(spec["network"])
        self.assertEqual(spec["command"][3], "/solve/answers.json")
        out = self.root / "verified"
        out.mkdir(exist_ok=True)
        result = out / "result.json"
        result.unlink(missing_ok=True)
        subprocess.run([sys.executable, str(adapter.HERE / "check.py"), str(self.root / "st/verify/problem.json"),
                        str(self.root / "answers.json"), "0.4"],
                       env={**os.environ, "ORBIT_OUTPUT": str(out)}, check=True)
        return adapter.score(self.req)

    def test_candidate_replays_original_grader_and_ignores_solve_scores(self):
        self.as_candidate()
        (self.root / "completion.json").write_text(json.dumps({
            "task_id": "HumanEval/0", "completion": PROBLEM["canonical_solution"]}))
        (self.root / "result.json").write_text(json.dumps({"task_id": "HumanEval/0", "result": "passed"}))
        for completion in (PROBLEM["canonical_solution"], "    return 0", "", "    while True: pass"):
            with self.subTest(completion=completion):
                (self.root / "answers.json").write_text(json.dumps({"HumanEval/0": completion}))
                score = self.verify_candidate()
                self.assertFalse(score["invalid"])
                self.assertEqual(score["metrics"]["pass"], 100 if completion == PROBLEM["canonical_solution"] else 0)
                self.assertEqual(score["review"]["details"]["result"], self.run_check(completion, "0.4"))
                normalized = json.loads((self.root / "verified/completion.json").read_text())
                self.assertEqual(normalized, {"task_id": "HumanEval/0", "completion": completion})

    def test_candidate_protocol_error_and_grader_failure_are_invalid(self):
        self.as_candidate()
        self.assertEqual(self.verify_candidate()["issues"], ["missing answers.json"])
        for raw in ("{", "[]", '{"other":"answer"}', '{"HumanEval/0":null}', '{"HumanEval/0":"","other":""}'):
            (self.root / "answers.json").write_text(raw)
            score = self.verify_candidate()
            self.assertEqual(score["failure"], "sample_rejected")
            self.assertEqual(score["issues"], ["malformed answers.json"])
            self.assertIsNone(score["score"])
        path = self.root / "verified/result.json"
        path.unlink()
        self.assertEqual(adapter.score(self.req)["failure"], "scorer_error")
        path.write_text(json.dumps({"task_id": "HumanEval/0", "result": "unknown"}))
        self.assertEqual(adapter.score(self.req)["failure"], "scorer_error")

    def test_other_data_is_refused(self):
        (self.root / adapter.DATA).write_bytes(gzip.compress(b"{}\n"))
        with self.assertRaisesRegex(ValueError, "not the pinned"):
            adapter.tasks(self.req)


if __name__ == "__main__":
    unittest.main()
