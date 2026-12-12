"""Synthetic protocol regression checks; these do not validate native simulation scores."""

import copy
import io
import sys
import json
import os
from pathlib import Path
import tempfile
import types
import unittest
from unittest.mock import patch

import adapter
import prepare
import services
import metered
import transfer


class RLEAdapterTests(unittest.TestCase):
    def test_native_fault_markers_are_invalid_even_with_nonzero_reward(self):
        for marker in ("scoring_error", "harness_crash", "infra_error", "grader_error", "infrastructure_failures"):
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

    def test_private_renderer_and_metered_simulator_keep_control_and_evidence_off_agent(self):
        with tempfile.TemporaryDirectory() as tmp:
            for family, total_cpu, total_mem in (("task03", 8, 24), ("task06", 4, 6)):
                req = {"trial": {"task": family + "/fixture", "staging": tmp}}
                spec = {"image": "fixture", "env": {"RLEBENCH_TASK": "TowerMaxHeight"}, "root": True,
                        "commandUser": "agent", "resources": {"cpus": total_cpu, "memGB": total_mem}}
                services.private_service(req, spec)
                sim = spec["services"][0]
                self.assertTrue(sim["noNetwork"])
                mask = next(m for m in spec["mounts"] if m["target"] == "/opt/private")
                self.assertEqual(mask["mode"], "ro")
                self.assertFalse(any(Path(mask["source"]).iterdir()))
                self.assertEqual(spec["volumeMounts"], [{"volume": "sockets", "target": "/run/rlebench", "mode": "ro"}])
                self.assertEqual(spec["commandUser"], "agent")
                self.assertEqual(sim["cpus"] + spec["resources"]["cpus"], total_cpu)
                self.assertEqual(sim["memGB"] + spec["resources"]["memGB"], total_mem)
                if family == "task03":
                    self.assertEqual(sim["gpusOf"], "main")
                    self.assertEqual(sim["collect"], ["/logs/verifier"])
                    self.assertEqual([h["service"] for h in spec["hooks"]], ["simulator", "simulator"])
                    req["solve"] = {"run": {"spec": spec}, "output": tmp}
                    req["benchmark"] = {"path": tmp}
                    toml = Path(tmp) / "tasks/task03/fixture/task.toml"
                    toml.parent.mkdir(parents=True)
                    toml.write_text('RLEBENCH_TASK = "TowerMaxHeight"\nRLEBENCH_LEVEL = "L1"\n')
                    sim["env"]["RLEBENCH_LEVEL"] = "L1"
                    verifier = services.metered_verify(req)["spec"]
                    sim["env"]["RLEBENCH_LEVEL"] = "L2"
                    with self.assertRaisesRegex(ValueError, "binding"):
                        services.metered_verify(req)
                    self.assertFalse(verifier["network"])
                    self.assertEqual(verifier["resources"]["gpus"], 0)
                    self.assertTrue(all(m["mode"] == "ro" for m in verifier["mounts"]))
                    self.assertNotIn("workspace", json.dumps(verifier))
                else:
                    self.assertEqual(sim["healthcheck"]["command"][-1], "/run/rlebench/task06-ready")
                    self.assertEqual(spec["hooks"][0]["service"], "simulator")
                    with self.assertRaisesRegex(ValueError, "renderer health"):
                        adapter.verify({**req, "solve": {"output": tmp}})
                spec["commandUser"] = "root"
                with self.assertRaisesRegex(ValueError, "isolated"):
                    services.private_service(req, spec)

    def test_six_stage_transfer_preserves_budgets_and_private_instructions(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            req = {"trial": {"task": "task02/x", "staging": tmp, "method": {"agent": "codex"}},
                   "benchmark": {"path": tmp}}
            for step in transfer.STEPS:
                path = root / "tasks/task02/x/steps" / step
                path.mkdir(parents=True)
                (path / "instruction.md").write_text(f"synthetic {step}")
            handoff = root / "rlebench/runtime/handoff.py"
            handoff.parent.mkdir(parents=True)
            handoff.write_text("# synthetic trusted helper")
            spec = {"mounts": [{"target": "/opt/private"}, {"target": "/solution"}]}
            sim = {"binds": [], "volumes": []}
            spec.update(volumes=[], volumeMounts=[], commandUser="agent")
            services.transfer_plan(req, spec, sim)
            self.assertEqual(spec["timeoutMin"], 833)
            self.assertEqual(sum(transfer.BUDGET.values()), 13 * 3600)
            self.assertEqual(set(json.loads((root / "instructions.json").read_text())), set(transfer.STEPS))
            self.assertNotIn("/instructions.json", json.dumps(spec))
            self.assertNotIn("/solution", json.dumps(spec))
            self.assertIn("/opt/private", json.dumps(spec))
            self.assertIn("/instructions.json", json.dumps(sim))
            self.assertNotIn("command", spec)
            self.assertEqual(spec["agentTask"]["wrapper"][-1], "codex")
            argv = ["codex", "exec", "--model", "demo", spec["agentTask"]["instruction"]]
            self.assertEqual(transfer.argv_for("codex", argv, "second"), [*argv[:-1], "second"])
            with self.assertRaisesRegex(ValueError, "fresh"):
                transfer.argv_for("codex", ["codex", "exec"], "missing prompt")
            req["trial"]["method"]["agent"] = "unvalidated-cli"
            with self.assertRaisesRegex(ValueError, "Codex and Claude"):
                services.transfer_plan(req, spec, sim)

    def test_transfer_peer_never_receives_grades_and_stops_on_a_private_failure(self):
        instructions = {s: f"public {s}" for s in transfer.STEPS}
        with tempfile.TemporaryDirectory() as tmp:
            verifier = Path(tmp) / "verifier"
            calls, sent = [], []

            def fake_command(argv, **kwargs):
                self.assertTrue(kwargs["check"])
                calls.append(argv)
                if argv[0] == "/opt/verify.sh":
                    (verifier / "diagnosis.json").write_text(json.dumps(
                        {"ledger_ok": True, "handoff_ok": True, "private": "secret",
                         "infrastructure_failures": 0}))

            def peer(steps):
                return types.SimpleNamespace(sendall=sent.append, makefile=lambda _: io.BytesIO(
                    "".join(s + "\n" for s in steps).encode()))

            with patch.object(transfer, "wait_for_scene"), patch.object(transfer, "Path", return_value=verifier), \
                    patch.object(transfer.shutil, "chown"), patch.object(transfer.subprocess, "run", side_effect=fake_command):
                with self.assertRaisesRegex(RuntimeError, "out-of-order"):
                    transfer.phases(peer(["eval_01"]), instructions)
                self.assertEqual(calls, [])
                sent.clear()
                transfer.phases(peer(transfer.STEPS), instructions)
                self.assertEqual(sent[-1], b"finished\n")
                self.assertEqual([json.loads(line) for line in sent[:-1]], [[s, instructions[s]] for s in transfer.STEPS])
                self.assertEqual(calls[:-1], [[cmd, step] for step in transfer.STEPS
                                             for cmd in ("/opt/control.sh", "/opt/verify.sh")])
                self.assertEqual(calls[-1][-2:], ["export", "eval_05"])

    def test_early_exit_waits_for_native_scene_without_ignoring_a_simulator_error(self):
        fixture = types.SimpleNamespace(read_state=lambda _: {"ready": False, "failures": 0})
        with patch.dict(sys.modules, {"rlebench.runtime.store": fixture}):
            with self.assertRaisesRegex(TimeoutError, "scene"):
                transfer.wait_for_scene(0)
            fixture.read_state = lambda _: {"ready": True, "failures": 1}
            with self.assertRaisesRegex(RuntimeError, "simulator failed"):
                transfer.wait_for_scene(0)
            fixture.read_state = lambda _: {"ready": True, "failures": 0}
            transfer.wait_for_scene(0)

    def test_transfer_cli_uses_fresh_home_nonroot_identity_and_closes_supervisor_fds(self):
        account = types.SimpleNamespace(pw_dir="/home/agent", pw_uid=1000, pw_gid=1000)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            home = root / "home"
            home.mkdir()
            (home / "previous-answer").write_text("synthetic previous session")
            template = root / "orbit/agent/codex"
            template.mkdir(parents=True)
            (template / "config.toml").write_text("# synthetic auth config")
            paths = {"/home/agent": home, "/orbit/agent": template.parent, "/proc": root / "proc"}
            stopped = []
            import shutil
            helper = types.SimpleNamespace(stop_agents=stopped.append, copy_regular=shutil.copytree)
            with patch.dict(sys.modules, {"handoff": helper}), \
                    patch.object(transfer, "Path", side_effect=lambda p: paths.get(str(p), Path(p))), \
                    patch.object(transfer.os, "chown"), patch.object(transfer.subprocess, "run") as child:
                for step in ("develop", "eval_01"):
                    transfer.launch("codex", ["codex", "exec", transfer.PROMPT], account, step, "public task")
                    kwargs = child.call_args.kwargs
                    self.assertEqual((kwargs["user"], kwargs["group"], kwargs["extra_groups"]), (1000, 1000, []))
                    self.assertTrue(kwargs["close_fds"])
                    self.assertEqual(kwargs["timeout"], transfer.BUDGET[step])
                    self.assertEqual(kwargs["env"]["CODEX_HOME"], str(home / "codex"))
                    self.assertFalse((home / "previous-answer").exists())
                    (home / "previous-answer").write_text("another prior transcript")
                self.assertEqual(stopped, [1000, 1000])
                account.pw_uid = 0
                with self.assertRaises(PermissionError):
                    transfer.launch("codex", [], account, "eval_02", "public task")

    def test_transfer_does_not_allow_partial_or_reordered_results(self):
        config = {"mode": "task02"}
        state = {"config": config, "phase": "finished", "finished_steps": list(transfer.STEPS), "failures": 0}
        diagnosis = {"ledger_ok": True, "handoff_ok": True, "infrastructure_failures": 0}
        metered.check(state, diagnosis, config, "eval_05")
        for steps in (["eval_05"], list(reversed(transfer.STEPS)), list(transfer.STEPS)[:-1]):
            with self.assertRaisesRegex(ValueError, "finalize"):
                metered.check({**state, "finished_steps": steps}, diagnosis, config, "eval_05")
        with self.assertRaisesRegex(ValueError, "handoff"):
            metered.check(state, {**diagnosis, "error": "restore failed"}, config, "eval_05")

    def test_unknown_native_control_hook_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "tasks/task01/synthetic"
            src.mkdir(parents=True)
            (src / "task.toml").write_text("[environment.healthcheck]\nchanged = true")
            with self.assertRaisesRegex(ValueError, "lifecycle"):
                services.planning_tree(Path(tmp), Path(tmp) / "plan", ["task01/synthetic"])

    def test_metered_replay_requires_exact_finished_state_and_no_native_infrastructure_failures(self):
        config = {"mode": "tabletop"}
        state = {"config": config, "phase": "finished", "finished_steps": ["attempt"], "failures": 0}
        diagnosis = {"ledger_ok": True, "handoff_ok": True, "infrastructure_failures": 0}
        metered.check(state, diagnosis, config, "attempt")
        for change in ({"phase": "evaluation"}, {"config": {}}, {"finished_steps": []}, {"failures": 1}):
            with self.assertRaises(ValueError):
                metered.check({**state, **change}, diagnosis, config, "attempt")
        for change in ({"ledger_ok": False}, {"handoff_ok": False}, {"infrastructure_failures": 1}):
            with self.assertRaises(ValueError):
                metered.check(state, {**diagnosis, **change}, config, "attempt")

    def test_native_build_contexts_and_isolated_grader(self):
        base = Path("/synthetic")
        targets = list(prepare.build_targets(base, "task06"))
        self.assertEqual(len(targets), 8)
        self.assertTrue(all(context == base if "-verifier:" in tag else context.name == "environment"
                            for tag, source, context, flags in targets))
        self.assertEqual(len(list(prepare.build_targets(base, "task03"))), 3)
        with self.assertRaisesRegex(ValueError, "reference"):
            adapter.solve({"trial": {"task": "task03/04-rubik-cube", "method": {"agent": "oracle"}}})

    def test_malformed_rewards_are_invalid(self):
        for value in (True, "0.4", -1, 2, float("nan"), float("inf")):
            with self.subTest(value=value):
                self.assertTrue(self.score({"reward": value})["invalid"])

    def score(self, reward):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "collected/logs/verifier/reward.json"
            path.parent.mkdir(parents=True)
            path.write_text(json.dumps(reward))
            req = {"verify": {"output": directory, "run": {"spec": {}}}}
            native = {"score": reward.get("reward"), "maxScore": 1, "invalid": False,
                      "review": {"files": [], "items": [], "details": {}}}
            with patch.object(adapter, "delegate", return_value=native):
                return adapter.score(req)

    def test_review_keeps_declared_kinds_and_lists_stages_and_checkpoints(self):
        with tempfile.TemporaryDirectory() as directory:
            verifier = Path(directory) / "collected/logs/verifier"
            verifier.mkdir(parents=True)
            (verifier / "reward.json").write_text(json.dumps({"reward": 0.5}))
            (verifier / "report.json").write_text(json.dumps({
                "gate_failed": ["S1.load"], "stages": {"validity": 1.0, "design": "n/a"},
                "checkpoints": {"S1.load": 0.0, "S2.run": 0.5}}))
            files = [{"label": "Tests", "phase": "verify", "path": "collected/logs/verifier/ctrf.json",
                      "kind": "tests", "fallback": "json"},
                     {"label": "Test output", "phase": "verify", "path": "collected/logs/verifier/test-stdout.txt"}]
            native = {"score": 0.5, "maxScore": 1, "invalid": False,
                      "review": {"files": files, "items": [], "details": {}}}
            req = {"verify": {"output": directory, "run": {"spec": {}}}}
            with patch.object(adapter, "delegate", return_value=native):
                review = adapter.score(req)["review"]
        self.assertEqual([f["kind"] for f in review["files"]], ["tests", "text"])
        self.assertEqual([(i["criterion"], i["type"], i["score"]) for i in review["items"]],
                         [("validity", "stage", 1.0), ("S1.load", "checkpoint", 0.0), ("S2.run", "checkpoint", 0.5)])
        self.assertIn("Gate failed", review["items"][1]["reasoning"])
        self.assertNotIn("reasoning", review["items"][2])
        self.assertEqual(self.score({"reward": 1})["review"]["items"], [])

    def test_pin_images_recurses_and_rejects_unprepared_images(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "orbit-images.json"
            digest = "sha256:" + "a" * 64
            path.write_text(json.dumps({"revision": adapter.REVISION, "images": {"native:dev": digest}}))
            req = {"benchmark": {"path": directory, "config": {}}}
            spec = {"image": "native:dev", "services": [{"image": "native:dev"}]}
            adapter.pin_images(req, spec, {})
            self.assertEqual(spec["image"], digest)
            self.assertEqual(spec["services"][0]["image"], digest)
            with self.assertRaisesRegex(ValueError, "missing immutable"):
                adapter.pin_images(req, {"image": "unprepared:dev"}, {})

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
            adapter.pin_images(req, {"image": image}, adapter.preparation_lock(root)["families"])
            (task / "instruction.md").write_text("modified fixture")
            with self.assertRaisesRegex(ValueError, "build inputs changed"):
                adapter.pin_images(req, {"image": image}, adapter.preparation_lock(root)["families"])

    def test_solve_and_verify_pin_images_without_rereading_task_content(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            task = root / "tasks/task08"
            task.mkdir(parents=True)
            (task / "task.toml").write_text("# synthetic catalog fixture")
            lock = adapter.preparation_lock(root)
            (root / "orbit-catalog.json").write_text(json.dumps(lock))
            image = "rlebench-task08-agent:dev"
            pinned_image = "sha256:" + "a" * 64
            (root / "orbit-images.json").write_text(json.dumps({
                "revision": adapter.REVISION, "images": {image: pinned_image},
                "inputs": {image: lock["families"]["task08"]},
            }))
            harbor = types.SimpleNamespace(returncode=0, stdout=json.dumps({"spec": {"image": image}}))
            req = {"benchmark": {"path": directory, "config": {"orbit": "/fixture/orbit"}},
                   "trial": {"task": "task08", "method": {"agent": "empty"}}}
            with patch.object(adapter, "checked_root", return_value=root), \
                    patch.object(adapter, "catalog", return_value={"task08": "task08"}), \
                    patch.object(adapter.subprocess, "run", return_value=harbor), \
                    patch.object(adapter, "prepared_hashes", side_effect=AssertionError("reread task bytes")):
                for operation in (adapter.solve, adapter.verify):
                    result = operation({**req, "op": operation.__name__})
                    self.assertEqual(result["spec"]["image"], pinned_image)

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
            artifacts = root / "solve/collected/logs/artifacts"
            artifacts.mkdir(parents=True)
            verifier = root / "verify/collected/logs/verifier"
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
            req = {"trial": {"task": "task08"}, "solve": {"output": str(root / "solve")},
                   "verify": {"output": str(root / "verify"), "run": {"spec": {}}}}
            with patch.object(adapter, "delegate", return_value={"score": 0, "invalid": True}):
                return adapter.score(req)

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
        self.assertIn(adapter.NETWORK_NOTE, result["issues"])


if __name__ == "__main__":
    unittest.main()
