"""Explicit CPU fixtures; these checks do not simulate robot physics."""
import json
import os
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch
import adapter
import prepare
import service
from verify import native_score


class AdapterTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        runtime = self.root / "runtime"
        runtime.mkdir()
        (runtime / "input.json").write_text('{"fixture":true}')
        image = "sha256:" + "a" * 64
        self.entry = {"image": image, "runtime": str(runtime), "nativeTask": "prepare_coffee",
            "files": {str(runtime / "input.json"): adapter.sha(runtime / "input.json")},
            "binds": [{"source": str(runtime), "target": str(runtime), "mode": "rw"}],
            "env": {}, "command": ["worker", "--output", "{output}"],
            "outputPrefix": str(runtime / "model_runs"), "deployment": {"name": "fixture", "image": image}}
        self.prepared = {"episodes": {"short/prepare_coffee": {"1": self.entry}},
                         "sourceFiles": {}, "revision": adapter.REVISION}
        self.req = {"benchmark": {}, "trial": {"id": "fixture-trial", "task": "short/prepare_coffee",
            "seed": 1, "method": {"agent": "empty", "name": "empty"}, "staging": str(self.root / "stage")}}
        self.addCleanup(patch.stopall)
        patch.object(adapter, "settings", return_value=(self.root, {"image": image}, self.prepared)).start()
        patch.object(adapter, "catalog", return_value={"short/prepare_coffee": set(range(1,31))}).start()

    def solve(self):
        return adapter.solve(self.req)["spec"]

    def test_isolation(self):
        spec = self.solve()
        self.assertEqual(spec["resources"]["gpus"], 0)
        self.assertEqual(spec["services"][0]["gpus"], 1)
        self.assertFalse(spec["network"])
        self.assertEqual(spec["services"][0]["networks"], ["robot"])
        self.assertEqual(spec["services"][0]["role"], "sim")
        self.assertNotIn("private.pem", json.dumps(spec["mounts"]))
        self.assertIn("/stage/runtime", spec["services"][0]["binds"][0]["source"])
        (self.root / "stage/runtime/input.json").write_text("trial mutation")
        self.assertEqual((self.root / "runtime/input.json").read_text(), '{"fixture":true}')

    def test_ordinal_and_changed_inputs_fail_before_staging(self):
        self.req["trial"]["seed"] = 0
        with self.assertRaisesRegex(ValueError, "ordinal"):
            self.solve()
        self.req["trial"]["seed"] = 1
        (self.root / "runtime/input.json").write_text("changed")
        with self.assertRaisesRegex(ValueError, "input changed"):
            self.solve()
        self.assertFalse((self.root / "stage").exists())

    def test_verify_restages_its_scripts_after_trial_cleanup(self):
        solve = self.solve()
        output = self.root / "solve"
        evidence = output / "services/environment/evidence"
        evidence.mkdir(parents=True)
        trial_stage = Path(self.req["trial"]["staging"])
        req = {**self.req, "solve": {"output": str(output), "run": {"spec": solve}}}
        first = adapter.verify(req)["spec"]
        shutil.rmtree(trial_stage)

        rescore = adapter.verify(req)["spec"]
        self.assertEqual(rescore, first)
        mount = next(mount for mount in rescore["mounts"] if mount["target"] == "/adapter")
        stage = Path(mount["source"])
        self.assertTrue((stage / "verify.py").is_file())
        self.assertTrue((stage / "evidence_helpers.py").is_file())
        self.assertEqual({path.name for path in stage.iterdir()}, {"verify.py", "evidence_helpers.py"})
        self.assertEqual(mount["mode"], "ro")
        self.assertIn({"source": str(evidence), "target": "/solve", "mode": "ro"}, rescore["mounts"])
        public = solve["services"][0]["env"][adapter.PUBLIC_KEY]
        self.assertEqual(rescore["env"][adapter.PUBLIC_KEY], public)

    def test_no_fabricated_scores(self):
        self.assertEqual(native_score({"status": "finished", "success": False,
            "scores": {"total": 3, "maximum": 8}}), (3/8, False))
        for bad in (
            {"status": "finished", "termination_reason": "client_closed", "success": False, "scores": {"total": 0, "maximum": 8}},
            {"status": "abandoned", "success": False, "scores": {"total": 0, "maximum": 8}},
            {"status": "finished", "success": True, "scores": {"total": 3}},
            {"status": "finished", "success": True, "scores": {"total": float("nan"), "maximum": 8}},
        ):
            with self.assertRaises((ValueError, KeyError)):
                native_score(bad)

    def test_tracks_separate_room_names_and_ordinals(self):
        names = {"short/prepare_coffee": "manipulation", "cloth/long_task_18": "long",
                 "cloth/collect_tablecloth": "manipulation", "composite/prepare_dinner": "openend",
                 "diagnostic/select_trash": "context", "diagnostic/failure_recovery_sofa": "recovery",
                 "diagnostic/coffee_bag_interference": "robustness",
                 "diagnostic/task_discovery--prepare_dinner": "discovery"}
        adapter.catalog.return_value = names
        listing = adapter.tasks(self.req)
        self.assertTrue(listing["official"]["groupOnly"])
        self.assertEqual(listing["official"]["groups"], names)
        self.assertEqual(listing["official"]["coverage"]["perTask"], 30)
        self.assertEqual(adapter.owner_name("composite/prepare_dinner"), "openend")
        self.assertEqual(adapter.owner_name("diagnostic/task_discovery--prepare_dinner"), "task_discovery")
        self.assertEqual(adapter.selected_ordinal({"ordinals": "27,2"}, 1), 27)
        with self.assertRaisesRegex(ValueError, "distinct"):
            adapter.ordinals({"ordinals": "1,1"})
        self.req["seedSubmission"] = {"tasks": ["short/prepare_coffee"], "seeds": 1}
        self.assertEqual(adapter.validate_seed_submission(self.req), {"ok": True})
        self.req["seedSubmission"]["seeds"] = 2
        with self.assertRaisesRegex(ValueError, "Prepare saved configurations"):
            adapter.validate_seed_submission(self.req)

    def test_settled_room_scores_and_contact_coverage(self):
        room = {"status": "finished", "evaluation_valid": True, "episode_id": "room",
                "native_outcome": {"scoreboard": {"a": {"score": 2, "maximum_score": 5},
                    "b": {"score": 1, "maximum_score": 2}}, "total_score": 3}}
        self.assertEqual(native_score(room, "openend"), (3/7, None))
        room.update(success=False, long_completion={"available": True, "success": False})
        self.assertEqual(native_score(room, "long_task_20"), (3/7, False))
        room["native_outcome"]["total_score"] = 5
        with self.assertRaisesRegex(ValueError, "settled"):
            native_score(room, "long_task_20")
        room["discovery"] = {"rule_version": "robotagentbench.task_discovery.object_coverage_budget.v2",
            "status": "completed", "episode_id": "room", "evaluation_valid": True, "success": False,
            "target_object_count": 2, "contacted_target_count": 1, "wrong_object_count": 3,
            "touch_budget": {"used": 4, "limit": 4}, "unmapped_collider_count": 0,
            "score": 1, "maximum_score": 2, "coverage": .5}
        self.assertEqual(native_score(room, "task_discovery"), (.5, False))
        room["discovery"]["touch_budget"]["limit"] = 5
        with self.assertRaisesRegex(ValueError, "contact budget"):
            native_score(room, "task_discovery")

    def test_dedicated_operator_cannot_write_inputs_or_use_room_worker(self):
        task = "spread_tablecloth"
        selected = self.root / "selection.json"
        operator, launch = self.root / "operator.json", self.root / "launch.json"
        locks = self.root / "locks"
        locks.mkdir()
        operator.write_text(json.dumps({"schema": "robotagentbench.cloth_operator.v1",
            "workspace": {"lock_root": "/locks", "output_root": "/out"},
            "gpu": 0, "outer_lifecycle": {"validation_watchdog_s": 600, "exclusive_gpu": True,
                 "no_automatic_retry": True, "owned_cleanup_required": True, "read_only_inputs": True}}))
        launch.write_text(json.dumps({"task_name": task}))
        row = {"task_id": task, "actual_seed": 31, "owner_config": str(operator),
               "launch": str(launch), "owner_config_sha256": adapter.sha(operator),
               "launch_sha256": adapter.sha(launch)}
        selected.write_text(json.dumps(row))
        inputs = self.root / "inputs.json"
        inputs.write_text(json.dumps([{"source": str(p), "target": str(p)} for p in (operator, launch)]))
        with patch.dict(os.environ, {"OMNI_KIT_ACCEPT_EULA": "YES"}):
            entry = prepare.dedicated(row, selected, "cloth", self.entry["image"], locks, inputs)
        group = "cloth/" + task
        adapter.catalog.return_value = {group: {1}}
        self.prepared["episodes"][group] = {"1": entry}
        self.req["trial"]["task"] = group
        spec = self.solve()
        bindings = spec["services"][0]["binds"]
        self.assertEqual({b["target"] for b in bindings if b["mode"] == "rw"}, {"/locks", "/out"})
        plan = adapter.read(self.root / "stage/plan.json")
        self.assertIn("robotagentbench.simulation.cloth.launcher", plan["command"])
        self.assertEqual(Path(plan["nativeOutput"]).parent, Path("/out"))
        self.assertIsNone(plan["runtime"])
        inputs.write_text(json.dumps([{"source": str(locks), "target": "/some/inputs"}]))
        with self.assertRaisesRegex(ValueError, "isolated"):
            prepare.dedicated(row, selected, "cloth", self.entry["image"], locks, inputs)
        inputs.write_text(json.dumps([{"source": str(launch), "target": str(launch), "mode": "rw"}]))
        with self.assertRaisesRegex(ValueError, "read-only"):
            prepare.dedicated(row, selected, "cloth", self.entry["image"], locks, inputs)

    def test_score_cannot_cross_revision(self):
        result = {"valid": True, "score": 1, "success": True, "plan": {
            "revision": "other", "task": self.req["trial"]["task"], "method": self.req["trial"]["method"],
            "ordinal": 1, "trial": "fixture-trial"}}
        output = self.root / "verify"
        output.mkdir()
        (output / "result.json").write_text(json.dumps(result))
        req = {**self.req, "verify": {"output": str(output)}}
        self.assertTrue(adapter.score(req)["invalid"])

    def test_native_namespace_only_translates_mounts_and_environment(self):
        argv = ["docker", "run", "--rm", "--network", "none", "--gpus", "all",
                "--env", "VK_DRIVER_FILES=/native.json", "--mount", "type=bind,src=/prepared,dst=/job,readonly",
                "sha256:fixture", "native"]
        binds, env = prepare.bindings(argv, "sha256:fixture")
        self.assertEqual(binds, [{"source": "/prepared", "target": "/job", "mode": "ro"}])
        self.assertEqual(env, {"VK_DRIVER_FILES": "/native.json"})
        argv[2:2] = ["--privileged"]
        with self.assertRaises(ValueError):
            prepare.bindings(argv, "sha256:fixture")

    def test_closed_service_blocks_motion(self):
        class FixtureBridge:
            instructions = "public native contract"
            def dispatch(self, call_id, name, args):
                return {"success": True, "contentItems": []}
        robot = service.RobotService(FixtureBridge(), {})
        self.assertEqual(robot.call("observe", {}, "one")["contentItems"][0]["text"], "public native contract")
        robot.closed = True
        with self.assertRaises(RuntimeError):
            robot.call("execute_actions", {}, "two")


if __name__ == "__main__":
    unittest.main()
