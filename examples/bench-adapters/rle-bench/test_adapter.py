"""Synthetic protocol regression checks; these do not validate native simulation scores."""

import copy
import json
import os
from pathlib import Path
import shutil
import tempfile
import types
import unittest
from unittest.mock import patch

import adapter
import prepare


class RLEAdapterTests(unittest.TestCase):
    def test_native_fault_markers_are_invalid_even_with_nonzero_reward(self):
        for marker in ("scoring_error", "harness_crash", "infra_error", "grader_error"):
            with self.subTest(marker=marker):
                result = self.score({"reward": 0.8, marker: 1})
                self.assertTrue(result["invalid"])
                self.assertEqual(result["failure"], "scorer_error")
                self.assertIsNone(result["score"])

    def test_empty_and_partial_rewards_preserve_native_value(self):
        for value in (0, 0.37, 1):
            result = self.score({"reward": value, "gated": 1, "scoring_error": 0})
            self.assertFalse(result["invalid"])
            self.assertEqual(result["score"], value)

    def test_malformed_rewards_are_invalid(self):
        for value in (True, "0.4", -1, 2, float("nan"), float("inf")):
            with self.subTest(value=value):
                self.assertTrue(self.score({"reward": value})["invalid"])

    def score(self, reward):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "harbor/t1/verifier/reward.json"
            path.parent.mkdir(parents=True)
            path.write_text(json.dumps(reward))
            req = {"solve": {"output": directory}, "trial": {"id": "t1"}}
            native = {"score": reward.get("reward"), "maxScore": 1, "invalid": False,
                      "review": {"files": [], "items": [], "details": {}}}
            with patch.object(adapter, "delegate", return_value=native):
                return adapter.score(req)

    def test_review_keeps_declared_kinds_and_lists_stages_and_checkpoints(self):
        with tempfile.TemporaryDirectory() as directory:
            verifier = Path(directory) / "harbor/t1/verifier"
            verifier.mkdir(parents=True)
            (verifier / "reward.json").write_text(json.dumps({"reward": 0.5}))
            (verifier / "report.json").write_text(json.dumps({
                "gate_failed": ["S1.load"], "stages": {"validity": 1.0, "design": "n/a"},
                "checkpoints": {"S1.load": 0.0, "S2.run": 0.5}}))
            files = [{"label": "Tests", "phase": "solve", "path": "harbor/t1/verifier/ctrf.json",
                      "kind": "tests", "fallback": "json"},
                     {"label": "Test output", "phase": "solve", "path": "harbor/t1/verifier/test-stdout.txt"}]
            native = {"score": 0.5, "maxScore": 1, "invalid": False,
                      "review": {"files": files, "items": [], "details": {}}}
            req = {"solve": {"output": directory}, "trial": {"id": "t1"}}
            with patch.object(adapter, "delegate", return_value=native):
                review = adapter.score(req)["review"]
        self.assertEqual([f["kind"] for f in review["files"]], ["tests", "text"])
        self.assertEqual([(i["criterion"], i["type"], i["score"]) for i in review["items"]],
                         [("validity", "stage", 1.0), ("S1.load", "checkpoint", 0.0), ("S2.run", "checkpoint", 0.5)])
        self.assertIn("Gate failed", review["items"][1]["reasoning"])
        self.assertNotIn("reasoning", review["items"][2])
        self.assertEqual(self.score({"reward": 1})["review"]["items"], [])

    def test_pin_images_resolves_and_rejects_unprepared_images(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "orbit-images.json"
            digest = "sha256:" + "a" * 64
            path.write_text(json.dumps({"revision": adapter.REVISION, "images": {"native:dev": digest}}))
            req = {"benchmark": {"path": directory, "config": {}}}
            self.assertEqual(adapter.pin_images(req, ["native:dev"], {}), {"native:dev": digest})
            with self.assertRaisesRegex(ValueError, "missing immutable"):
                adapter.pin_images(req, ["unprepared:dev"], {})

    def test_catalog_requires_all_native_tasks_and_keeps_nested_ids(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with self.assertRaisesRegex(ValueError, "incomplete"):
                adapter.catalog(root)
            for family, count in adapter.COUNTS.items():
                for index in range(count):
                    directory = root / "tasks" / family
                    if count > 1:
                        directory /= f"case-{index}"
                    directory.mkdir(parents=True, exist_ok=True)
                    (directory / "task.toml").write_text("# synthetic catalog fixture")
            result = adapter.catalog(root)
            self.assertEqual(len(result), 51)
            self.assertEqual(result["task01/case-0"], "task01/case-0")
            self.assertEqual(result["task08"], "task08")

    def test_tasks_do_not_inherit_the_harbor_official_rule(self):
        harbor = {"tasks": [{"id": "task08", "title": None, "supported": True, "reason": None, "tags": {}}],
                  "official": {"name": "Harbor mean reward", "metric": "score", "errors": "fail",
                               "unit": "sample", "failValue": 0}}
        with patch.object(adapter, "delegate", return_value=harbor), \
                patch.object(adapter, "catalog", return_value={"task08": "task08"}):
            reply = adapter.tasks({"benchmark": {"path": "/rle", "config": {}}})
        self.assertNotIn("official", reply)
        self.assertEqual(reply["tasks"][0]["id"], "task08")

    def test_generated_instruction_change_invalidates_preparation(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            task = root / "tasks/task08"
            task.mkdir(parents=True)
            (task / "task.toml").write_text("# synthetic catalog fixture")
            instruction = task / "instruction.md"
            instruction.write_text("original fixture")
            lock = {"revision": adapter.REVISION, "digest": adapter.prepared_digest(root)}
            (root / "orbit-catalog.json").write_text(json.dumps(lock))
            adapter.check_prepared(root)
            instruction.write_text("modified fixture")
            with self.assertRaisesRegex(ValueError, "files changed"):
                adapter.check_prepared(root)

    def test_validated_catalog_reuses_family_digests_and_catches_same_mtime_edits(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            task = root / "tasks/task08"
            task.mkdir(parents=True)
            (task / "task.toml").write_text("# synthetic catalog fixture")
            instruction = task / "instruction.md"
            instruction.write_text("original")
            lock_path = root / "orbit-catalog.json"
            lock = adapter.preparation_lock(root)
            lock_path.write_text(json.dumps(lock))
            with patch.object(adapter, "prepared_hashes", side_effect=AssertionError("reread task bytes")):
                self.assertEqual(adapter.check_prepared(root), {"task08": lock["digest"]})
            lock_path.write_text(json.dumps({**lock, "digest": "0" * 64}))
            with self.assertRaisesRegex(ValueError, "files changed"):
                adapter.check_prepared(root)
            lock_path.write_text(json.dumps(lock))

            before = instruction.stat()
            instruction.write_text("modified")
            os.utime(instruction, ns=(before.st_atime_ns, before.st_mtime_ns))
            with self.assertRaisesRegex(ValueError, "files changed"):
                adapter.check_prepared(root)
            instruction.write_text("original")
            self.assertEqual(adapter.check_prepared(root), {"task08": lock["digest"]})
            extra = task / "extra.md"
            extra.write_text("new generated file")
            with self.assertRaisesRegex(ValueError, "files changed"):
                adapter.check_prepared(root)
            extra.unlink()
            instruction.unlink()
            with self.assertRaisesRegex(ValueError, "files changed"):
                adapter.check_prepared(root)

    def test_refresh_upgrades_legacy_lock_only_for_unchanged_content(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            task = root / "tasks/task08"
            task.mkdir(parents=True)
            source = task / "task.toml"
            source.write_text("# synthetic catalog fixture")
            lock = root / "orbit-catalog.json"
            legacy = {"revision": adapter.REVISION, "digest": adapter.prepared_digest(root)}
            lock.write_text(json.dumps(legacy))
            prepare.record_preparation(root, refresh=True)
            refreshed = json.loads(lock.read_text())
            self.assertEqual(refreshed["digest"], legacy["digest"])
            self.assertEqual(refreshed["families"], {"task08": legacy["digest"]})

            source.write_text("# changed fixture")
            with self.assertRaisesRegex(ValueError, "files changed"):
                prepare.record_preparation(root, refresh=True)
            self.assertEqual(json.loads(lock.read_text()), refreshed)

    def test_image_inputs_must_match_the_current_prepared_task(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            task = root / "tasks/task08"
            task.mkdir(parents=True)
            (task / "task.toml").write_text("# synthetic catalog fixture")
            image = "rlebench-task08-agent:dev"
            lock = {"revision": adapter.REVISION, "images": {image: "sha256:" + "a" * 64},
                    "inputs": {image: adapter.prepared_digest(root, "task08")}}
            (root / "orbit-images.json").write_text(json.dumps(lock))
            req = {"benchmark": {"path": directory, "config": {}}}
            adapter.pin_images(req, [image], adapter.preparation_lock(root)["families"])
            (task / "instruction.md").write_text("modified fixture")
            with self.assertRaisesRegex(ValueError, "build inputs changed"):
                adapter.pin_images(req, [image], adapter.preparation_lock(root)["families"])

    def test_solve_stages_pins_without_rehashing_catalog(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            task = root / "tasks/task08"
            task.mkdir(parents=True)
            (task / "task.toml").write_text('[environment]\ndocker_image = "rlebench-task08-agent:dev"\n'
                                            '[verifier.environment]\ndocker_image = "rlebench-task08-agent:dev"\n')
            lock = adapter.preparation_lock(root)
            (root / "orbit-catalog.json").write_text(json.dumps(lock))
            image = "rlebench-task08-agent:dev"
            pinned_image = "sha256:" + "a" * 64
            (root / "orbit-images.json").write_text(json.dumps({
                "revision": adapter.REVISION, "images": {image: pinned_image},
                "inputs": {image: lock["families"]["task08"]},
            }))
            harbor = types.SimpleNamespace(returncode=0, stdout=json.dumps({"spec": {"backend": "process"}}))
            req = {"benchmark": {"path": directory, "config": {"orbit": "/fixture/orbit",
                    "runtime": "official", "harborPython": "/fixture/python"}}, "op": "solve",
                   "trial": {"task": "task08", "method": {"agent": "empty"}, "staging": str(root / "trial")}}
            with patch.object(adapter, "checked_root", return_value=root), \
                    patch.object(adapter, "catalog", return_value={"task08": "task08"}), \
                    patch.object(adapter.subprocess, "run", return_value=harbor) as run, \
                    patch.object(adapter, "prepared_hashes", side_effect=AssertionError("reread task bytes")):
                adapter.solve(req)
                sent = json.loads(run.call_args.kwargs["input"])
                pinned = Path(sent["benchmark"]["path"]) / "task.toml"
                self.assertEqual(pinned.read_text().count(pinned_image), 2)
                adapter.solve(req)
                self.assertEqual(json.loads(run.call_args.kwargs["input"]), sent)
                with self.assertRaisesRegex(ValueError, "within the solve"):
                    adapter.verify(req)
                req["benchmark"]["config"]["runtime"] = "orbit"
                with self.assertRaisesRegex(ValueError, "runtime=official"):
                    adapter.solve(req)
                self.assertEqual(run.call_count, 2)

    def test_proven_native_submission_rejection_is_valid_zero(self):
        for kind in ("robot_size", "controller_size", "symlink", "directory"):
            with self.subTest(kind=kind):
                result = self.submission_rejection(kind)
                self.assertFalse(result["invalid"])
                self.assertEqual(result["score"], 0)
                self.assertNotIn("failure", result)

    def test_rejection_text_cannot_override_unknown_grader_failures(self):
        self.assertTrue(self.submission_rejection("small_file")["invalid"])
        self.assertTrue(self.submission_rejection("robot_size", native_stack=False)["invalid"])
        self.assertTrue(self.submission_rejection("robot_size", reward={"reward": 0.5, "scoring_error": 1})["invalid"])
        self.assertTrue(self.submission_rejection("robot_size", reward={"reward": 0, "scoring_error": 1, "infra_error": 1})["invalid"])
        self.assertTrue(self.submission_rejection("robot_size", reward={"reward": False, "scoring_error": 1})["invalid"])
        self.assertTrue(self.submission_rejection("directory", native_fdopen=False)["invalid"])

    def submission_rejection(self, kind, *, native_stack=True, native_fdopen=True, reward=None):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            artifacts = root / "solve/harbor/t1/artifacts/logs/artifacts"
            artifacts.mkdir(parents=True)
            verifier = root / "solve/harbor/t1/verifier"
            verifier.mkdir(parents=True)
            name = "controller.py" if kind == "controller_size" else "robot.xml"
            path = artifacts / name
            if kind == "symlink":
                path.symlink_to("/unavailable-fixture-target")
                error = f"OSError: [Errno 40] Too many levels of symbolic links: '/logs/artifacts/{name}'"
            elif kind == "directory":
                path.mkdir()
                error = "IsADirectoryError: [Errno 21] Is a directory: 3"
            else:
                with path.open("wb") as file:
                    file.truncate(2 if kind == "small_file" else (1048577 if kind == "controller_size" else 4194305))
                error = f"ValueError: invalid submitted file: {name}"
            stack = '  File "/tests/score_task.py", line 56, in _stage_submission\n' if native_stack else ""
            if native_fdopen:
                stack += '    with os.fdopen(fd, "rb") as source:\n'
            (verifier / "test-stdout.txt").write_text(stack + error + "\n")
            reward = reward if reward is not None else {"reward": 0.0, "scoring_error": 1}
            (verifier / "reward.json").write_text(json.dumps(reward))
            req = {"trial": {"task": "task08", "id": "t1"}, "solve": {"output": str(root / "solve")}}
            with patch.object(adapter, "delegate", return_value={"score": 0, "invalid": False}):
                return adapter.score(req)

    def task_inputs(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        src = root / "tasks/task08"
        (src / "tests").mkdir(parents=True)
        (src / "tests/check.py").write_text("pass\n")
        names = ["rlebench-task08-agent:dev", "rlebench-task08-verifier:dev"]
        (src / "task.toml").write_text(
            f'[environment]\ndocker_image = "{names[0]}"\n[verifier.environment]\ndocker_image = "{names[1]}"\n')
        pins = {name: "sha256:" + char * 64 for name, char in zip(names, "ab")}
        lock = {"revision": adapter.REVISION, "images": pins, "inputs": dict.fromkeys(names, "same")}
        (root / "orbit-images.json").write_text(json.dumps(lock))
        req = {"benchmark": {"path": str(root)}, "trial": {"staging": str(root / "trial")}}
        return req, src, {"task08": "same"}

    def test_official_task_pins_both_images_without_mutating_prepared_source(self):
        req, src, digests = self.task_inputs()
        source = (src / "task.toml").read_text()
        pinned = adapter.stage_pinned_task(req, src, digests)
        for char in "ab":
            self.assertIn("sha256:" + char * 64, (pinned / "task.toml").read_text())
        self.assertEqual((src / "task.toml").read_text(), source)
        with self.assertRaisesRegex(ValueError, "inputs changed"):
            adapter.pinned_config(req, src, {"task08": "altered"})

    def test_failed_copy_then_repeated_solve_planning(self):
        args = self.task_inputs()
        parent = Path(args[0]["trial"]["staging"]) / "pinned"
        with patch.object(shutil, "copy2", side_effect=OSError("disk full")):
            with self.assertRaisesRegex(OSError, "disk full"):
                adapter.stage_pinned_task(*args)
        self.assertEqual(list(parent.iterdir()), [])
        pinned = adapter.stage_pinned_task(*args)
        original = (pinned / "tests/check.py").stat()
        with patch.object(shutil, "copytree", side_effect=AssertionError("unexpected second copy")):
            self.assertEqual(adapter.stage_pinned_task(*args), pinned)
        self.assertTrue(os.path.samestat(original, (pinned / "tests/check.py").stat()))
        self.assertEqual(list(parent.iterdir()), [pinned])

    def test_retry_rejects_changed_input_or_nonidentical_private_copy(self):
        for change in ("input", "image", "extra", "missing", "mode", "hardlink", "symlink", "directory"):
            with self.subTest(change=change):
                args = self.task_inputs()
                pinned = adapter.stage_pinned_task(*args)
                script = pinned / "tests/check.py"
                if change == "input":
                    (args[1] / "tests/check.py").write_text("True\n")
                elif change == "image":
                    images = Path(args[0]["benchmark"]["path"]) / "orbit-images.json"
                    images.write_text(images.read_text().replace("a" * 64, "c" * 64))
                elif change == "extra":
                    (pinned / "extra").write_text("keep")
                elif change == "missing":
                    script.unlink()
                elif change == "mode":
                    script.chmod(0o700)
                elif change == "hardlink":
                    os.link(script, pinned.parent / "other")
                elif change == "symlink":
                    script.unlink()
                    script.symlink_to(args[1] / "tests/check.py")
                else:
                    saved = pinned.with_name("other")
                    pinned.rename(saved)
                    pinned.symlink_to(saved, target_is_directory=True)
                with self.assertRaisesRegex(ValueError, "differs"):
                    adapter.stage_pinned_task(*args)
                if change == "input":
                    self.assertEqual(script.read_text(), "pass\n")
                if change == "extra":
                    self.assertEqual((pinned / "extra").read_text(), "keep")

    def test_replaced_staging_is_neither_published_nor_removed(self):
        args = self.task_inputs()
        copy = shutil.copytree
        parent = Path(args[0]["trial"]["staging"]) / "pinned"
        def exchange(source, target, *options, **kwargs):
            copy(source, target, *options, **kwargs)
            if source != args[1]:
                return
            target.rename(parent / "saved")
            target.mkdir()
            (target / "other").write_text("keep")

        with patch.object(shutil, "copytree", side_effect=exchange):
            with self.assertRaisesRegex(ValueError, "staging changed"):
                adapter.stage_pinned_task(*args)
        self.assertFalse((parent / "task08").exists())
        foreign, = parent.glob(".preparing-*/other")
        self.assertEqual(foreign.read_text(), "keep")
        saved = parent.with_name("original")
        parent.rename(saved)
        parent.symlink_to(saved, target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "real directories"):
            adapter.stage_pinned_task(*args)
        self.assertFalse((saved / "task08").exists())

    def test_official_score_requires_trusted_trial_and_uses_solve_evidence(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "harbor/t1/verifier"
            (path / "media").mkdir(parents=True)
            (path / "media/frame.png").write_bytes(b"fixture")
            (path / "reward.json").write_text('{"reward": 0.5}')
            req = {"benchmark": {"config": {"runtime": "official"}}, "trial": {"task": "task08", "id": "t1"},
                   "solve": {"output": directory}}
            rejected = {"invalid": True, "score": None, "failure": "infra"}
            with patch.object(adapter, "delegate", return_value=rejected):
                self.assertEqual(adapter.score(req), rejected)
            with patch.object(adapter, "delegate", return_value={"score": 0.5, "invalid": False}):
                reply = adapter.score(req)
                self.assertEqual(reply["review"]["files"][0]["phase"], "solve")
                self.assertEqual(reply["review"]["files"][0]["path"], "harbor/t1/verifier/media/frame.png")
                (path / "reward.json").write_text('{"reward": 0.8}')
                self.assertTrue(adapter.score(req)["invalid"])

    def test_unsafe_native_grader_is_rejected_at_all_execution_entries(self):
        req = {"trial": {"task": "task09"}}
        for operation in (adapter.solve, adapter.verify):
            with self.assertRaisesRegex(ValueError, "verifier UID"):
                operation(req)
        self.assertTrue(adapter.score(req)["invalid"])

    def test_solve_keeps_agent_task_and_upstream_budget(self):
        native = {"spec": {"image": "native:dev", "timeoutMin": 120,
                            "resources": {"gpus": 0, "cpus": 4, "memGB": 4},
                            "agentTask": {"instruction": "native instructions"}}}
        with patch.object(adapter, "delegate", return_value=copy.deepcopy(native)):
            result = adapter.solve({"trial": {"task": "task08", "method": {"agent": "claude-code"}}})
        self.assertEqual(result["spec"]["agentTask"], native["spec"]["agentTask"])
        self.assertEqual(result["spec"]["timeoutMin"], 120)
        self.assertNotIn("command", result["spec"])
        self.assertNotIn("issues", result)


if __name__ == "__main__":
    unittest.main()
