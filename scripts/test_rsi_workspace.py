"""Offline checks for the workspace driver, with explicit input fixtures."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1] / "examples" / "rsi" / "workspace"


def module(name):
    spec = importlib.util.spec_from_file_location("workspace_" + name, ROOT / (name + ".py"))
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


agent = module("agent")
pack = module("pack")


class WorkspaceTests(unittest.TestCase):
    def test_loop_goal_and_observation(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "harness.json").write_text(json.dumps({"entrypoint": "fixture.py"}))
            (root / "fixture.py").write_text(
                "import json, pathlib, sys\n"
                "task = json.loads(pathlib.Path(sys.argv[2]).read_text())\n"
                "assert task == {'goal': 'write the output'}\n"
                "rows = [{'reply':'test','step':0}, {'command':'echo ok','step':0,'output':'ok'},"
                "{'usage':{'input_tokens':11,'output_tokens':3}}]\n"
                "pathlib.Path('trace.jsonl').write_text('\\n'.join(map(json.dumps,rows)))\n"
            )
            previous = Path.cwd()
            try:
                os.chdir(root)
                env = dict(SOLVER_MODEL="test", SOLVER_BASE_URL="http://localhost",
                           SOLVER_API_KEY="fixture", SOLVER_TURNS="4", SOLVER_MAX_TOKENS="8")
                with patch.dict(os.environ, env):
                    steps, prompt, answer, reason = agent.loop(root, root, "write the output")
                    with self.assertRaises(FileExistsError):
                        agent.loop(root, root, "stale")
            finally:
                os.chdir(previous)
            self.assertEqual((prompt, answer, reason), (11, 3, None))
            self.assertEqual([row["step_id"] for row in steps], [1, 2])
            self.assertEqual(steps[1]["observation"]["results"][0]["content"], "ok")

    def test_loop_repeated_commands_keep_distinct_observations_in_both_exports(self):
        events = [
            {"step": 1, "reply": "inspect"},
            {"step": 1, "command": "echo one", "output": "one"},
            {"step": 1, "command": "echo two", "output": "two"},
            {"step": 1, "reply": "retry"},
            {"step": 1, "command": "echo two", "output": "again"},
        ]
        checkpoint = agent.partial_steps("loop", "question", events[:3])
        partial = agent.partial_steps("loop", "question", events)
        final, _, _ = agent.loop_steps(iter(events))
        self.assertEqual(checkpoint[1], partial[1])
        expected = [("echo one", "one"), ("echo two", "two"), ("echo two", "again")]
        for rows in (final, partial[1:]):
            calls = [c for row in rows for c in row["tool_calls"]]
            results = [r for row in rows for r in row["observation"]["results"]]
            ids = [c["tool_call_id"] for c in calls]
            self.assertEqual(len(set(ids)), len(expected))
            self.assertEqual([r["source_call_id"] for r in results], ids)
            self.assertEqual([(c["arguments"]["command"], r["content"])
                              for c, r in zip(calls, results)], expected)
        self.assertEqual([r["tool_calls"] for r in final], [r["tool_calls"] for r in partial[1:]])

    def test_miniswe_uses_private_trace_and_requires_a_terminal_event(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            (home / "harness.json").write_text(json.dumps({"entrypoint": "candidate.py"}))
            (home / "candidate.py").write_text(
                "import json, os, pathlib, sys\n"
                "goal = json.loads(pathlib.Path(sys.argv[2]).read_text())['goal']\n"
                "rows = [{'step':1, 'reply':'', 'command':'pwd', 'output':'ok'}]\n"
                "if goal == 'complete': rows.append({'usage':{'input_tokens':7}, 'exit_status':'LimitsExceeded'})\n"
                "pathlib.Path(os.environ['HG_TRACE_PATH']).write_text('\\n'.join(map(json.dumps, rows)))\n"
            )
            env = dict(SOLVER_MODEL="fixture", SOLVER_BASE_URL="http://localhost/v1",
                       SOLVER_API_KEY="fixture", SOLVER_TURNS="1", SOLVER_MAX_TOKENS="32")
            with patch.dict(os.environ, env):
                with tempfile.TemporaryDirectory() as scratch:
                    with self.assertRaisesRegex(ValueError, "Incomplete MiniSWE"):
                        agent.loop(home, Path(scratch), "partial", miniswe=True)
                with tempfile.TemporaryDirectory() as scratch:
                    steps, prompt, completion, reason = agent.loop(home, Path(scratch), "complete", miniswe=True)
            self.assertEqual((prompt, completion, reason), (7, None, "LimitsExceeded"))
            self.assertEqual(steps[1]["tool_calls"][0]["arguments"], {"command": "pwd"})
            self.assertFalse((home / "trace.jsonl").exists())

    def test_miniagent_preserves_tool_evidence_and_generation_limits(self):
        response = {
            "messages": [
                {"role": "user", "content": "question"},
                {"role": "assistant", "tool_calls": [
                    {"id": "call1", "function": {"name": "shell", "arguments": '{"x":1}'}}]},
                {"role": "tool", "tool_call_id": "call1", "content": "ok"},
                {"role": "assistant", "content": "partial"},
            ],
            "usage": [{"usage": {"prompt_tokens": 10, "completion_tokens": 7}}],
            "stop_reason": "llm_error: Chat Completions generation did not complete: length (output_tokens=7)",
        }
        steps, prompt, answer, reason = agent.mini_result(response)
        self.assertEqual((prompt, answer, reason), (10, 7, "output_token_limit"))
        self.assertEqual(steps[1]["tool_calls"][0]["arguments"], {"x": 1})
        self.assertEqual(steps[1]["observation"]["results"][0]["source_call_id"], "call1")
        self.assertEqual(steps[-1]["message"], "partial")
        response["stop_reason"] = "llm_error: connection error"
        with self.assertRaisesRegex(RuntimeError, "interaction failed"):
            agent.mini_result(response)

    def test_no_response_rejected_and_secrets_redacted(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = dict(SOLVER_MODEL="test", SOLVER_API_KEY="fixture-key", SOLVER_HOME=tmp, SOLVER_VERSION="1")
            with patch.dict(os.environ, env), patch.object(sys, "argv", ["driver", "miniagent", "prompt"]):
                row = {"source": "agent", "message": "  ", "step_id": 1}
                with patch.object(agent, "miniagent", return_value=([row], 0, 0, "no_final_text")):
                    with self.assertRaisesRegex(RuntimeError, "no model response"):
                        agent.main()
                path = Path(tmp) / "orbit-trajectory.json"
                failed = json.loads(path.read_text())
                self.assertEqual([s["source"] for s in failed["steps"]], ["user"])
                self.assertIn("no model response", failed["final_metrics"]["extra"]["error"])
                path.unlink()
                row["message"] = "visible fixture-key"
                with patch.object(agent, "miniagent", return_value=([row], 3, 1, "completed")):
                    agent.main()
                    with self.assertRaises(FileExistsError):
                        agent.main()
                self.assertNotIn("fixture-key", path.read_text())
                self.assertEqual(json.loads(path.read_text())["final_metrics"]["extra"]["stop_reason"], "completed")

    def test_private_ownership_before_each_publication(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "orbit-trajectory.json"
            called = []
            owner = (123, 456)

            def transfer(fd, uid, gid):
                info = os.fstat(fd)
                self.assertEqual((uid, gid), owner)
                self.assertEqual(info.st_mode & 0o777, 0o600)
                self.assertGreater(info.st_size, 0)
                if called:
                    self.assertEqual(path.read_text(), "partial\n")
                else:
                    self.assertFalse(path.exists())
                called.append(info.st_ino)

            with patch.object(os, "fchown", side_effect=transfer):
                for payload in ("partial", "final"):
                    inode = agent.publish_trajectory(path, payload, owner)
                    self.assertEqual(inode, called[-1])
                    self.assertEqual(inode, path.stat().st_ino)
            self.assertEqual(len(called), 2)
            self.assertEqual(path.read_text(), "final\n")

    def test_publication_failure_keeps_previous_file_and_cleans_up(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "orbit-trajectory.json"
            with patch.object(os, "fchown", side_effect=PermissionError) as transfer:
                agent.publish_trajectory(path, "partial", None)
                transfer.assert_not_called()
                with self.assertRaises(PermissionError):
                    agent.publish_trajectory(path, "final", (123, 456))
            self.assertEqual(path.read_text(), "partial\n")
            self.assertEqual(list(Path(tmp).iterdir()), [path])

    def test_failed_candidate_keeps_exact_native_trace_and_child_traceback(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            (home / "harness.json").write_text(json.dumps({"entrypoint": "candidate.py"}))
            raw = (b'{"step":1,"reply":"working"}\r\n'
                   b'{"step":1,"command":"pwd","output":"out","returncode":0}\n'
                   b'{"step":2,"reply":')
            (home / "candidate.py").write_text(
                "import os, pathlib\n"
                f"pathlib.Path(os.environ['HG_TRACE_PATH']).write_bytes({raw!r})\n"
                "().insert(0, 'test')\n")
            env = dict(os.environ, SOLVER_HOME=tmp, SOLVER_TURNS="4", SOLVER_MAX_TOKENS="123",
                       SOLVER_MODEL="fixture", SOLVER_VERSION="1", SOLVER_API_KEY="fixture-key",
                       SOLVER_BASE_URL="http://localhost", SOLVER_TIMING="0")
            process = subprocess.run([sys.executable, "-B", ROOT / "agent.py", "miniswe", "task"],
                                     cwd=home, env=env, capture_output=True, timeout=20)
            self.assertNotEqual(process.returncode, 0)
            native = home / "orbit-failed-trace.jsonl"
            self.assertEqual(native.read_bytes(), raw)
            self.assertEqual(native.stat().st_mode & 0o777, 0o600)
            trace = json.loads((home / "orbit-trajectory.json").read_text())
            self.assertEqual(trace["extra"]["orbit"]["completeness"], "truncated")
            self.assertEqual([s["source"] for s in trace["steps"]], ["user", "agent"])
            self.assertEqual(trace["steps"][1]["observation"]["results"][0]["content"], "out")
            extra = trace["final_metrics"]["extra"]
            self.assertEqual(extra["stop_reason"], "workspace_error")
            self.assertIn('candidate.py", line 3', extra["error"])
            self.assertIn("AttributeError: 'tuple' object has no attribute 'insert'", extra["error"])
            self.assertIn(extra["error"].encode(), process.stderr)

    def test_interruptions_preserve_native_responses_only(self):
        import time

        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            path = home / "orbit-trajectory.json"
            env = dict(SOLVER_MODEL="test", SOLVER_API_KEY="fixture-key", SOLVER_HOME=tmp, SOLVER_VERSION="1")

            def respond(_, scratch, instruction):
                trace = scratch / "runs/run_1/trace.jsonl"
                trace.parent.mkdir(parents=True)
                events = [
                    {"kind": "assistant", "turn": 1, "content": "", "n_tool_calls": 1},
                    {"kind": "tool_call", "turn": 1, "tool": "shell", "args": {"command": "pwd"},
                     "result": "fixture-key"},
                ]
                trace.write_text("".join(json.dumps(e) + "\n" for e in events) + '{"incomplete":')
                for _ in range(100):
                    if path.exists():
                        break
                    time.sleep(0.05)
                self.assertNotIn("fixture-key", path.read_text())
                partial = json.loads(path.read_text())
                self.assertEqual(partial["final_metrics"]["extra"]["stop_reason"], "partial_trace")
                self.assertEqual(partial["steps"][1]["tool_calls"][0]["function_name"], "shell")
                self.assertIsNone(partial["final_metrics"]["total_prompt_tokens"])
                if instruction == "fail":
                    raise RuntimeError("fixture failure")
                return partial["steps"], 6, 4, "completed"

            with patch.dict(os.environ, env), patch.object(agent, "miniagent", side_effect=respond):
                with patch.object(sys, "argv", ["driver", "miniagent", "fail"]):
                    with self.assertRaisesRegex(RuntimeError, "fixture failure"):
                        agent.main()
                failed = json.loads(path.read_text())
                self.assertEqual(failed["final_metrics"]["extra"]["stop_reason"], "workspace_error")
                self.assertIn("RuntimeError: fixture failure", failed["final_metrics"]["extra"]["error"])
                self.assertEqual(failed["steps"][1]["tool_calls"][0]["function_name"], "shell")
                self.assertNotIn("fixture-key", path.read_text())
                native = (home / "orbit-failed-trace.jsonl").read_bytes()
                self.assertIn(b"fixture-key", native)
                self.assertTrue(native.endswith(b'{"incomplete":'))
                path.unlink()
                with patch.object(sys, "argv", ["driver", "miniagent", "ok"]):
                    agent.main()
                final = json.loads(path.read_text())["final_metrics"]
                self.assertEqual((final["extra"]["stop_reason"], final["total_prompt_tokens"]), ("completed", 6))

        events = [{"step": 1, "reply": "  "}, {"step": 2, "reply": "native reply"}]
        self.assertEqual([s["message"] for s in agent.partial_steps("loop", "question", events)], ["question", "native reply"])
        self.assertEqual(len(agent.partial_steps("miniagent", "q", [{"kind": "model_usage"}])), 1)

    def test_dsh_checks_completion_model_and_usage_in_fixtures(self):
        standin = type("FlashFixture", (), {"Agent": object, "Trajectory": object})
        with patch.dict(sys.modules, {"flashrsi.core": standin}):
            worker = module("flash_dsh")
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            session = tmp / "sessions" / "workspace" / "id" / "session.v4.jsonl.zstd"
            session.parent.mkdir(parents=True)
            session.touch()
            rows = [
                {"type": "request/context", "data": {"model": "test"}},
                {"type": "assistant/message", "data": {"usage": {"inputTokens": 22, "outputTokens": 3}}},
                {"type": "turn/end", "data": {"reason": {"kind": "completed"}}},
            ]
            with patch.object(worker.subprocess, "check_output") as decode:
                decode.return_value = b"\n".join(json.dumps(row).encode() for row in rows)
                self.assertEqual(worker.receipt(tmp, "test"), {"input_tokens": 22, "output_tokens": 3})
                with self.assertRaisesRegex(ValueError, "unexpected model"):
                    worker.receipt(tmp, "other")
                decode.return_value = b"\n".join(json.dumps(row).encode() for row in rows[:-1])
                with self.assertRaisesRegex(ValueError, "Incomplete"):
                    worker.receipt(tmp, "test")

    def test_packaged_runtime_is_reproducible_and_never_follows_links(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            prefix = root / "prefix"
            (prefix / "bin").mkdir(parents=True)
            (prefix / "bin/python3.12").write_bytes(b"fixture")
            self.assertEqual(pack.build(prefix, root / "a"), pack.build(prefix, root / "b"))
            with self.assertRaisesRegex(ValueError, "outside"):
                pack.build(prefix, prefix / "bad")
            (prefix / "link").symlink_to(root / "a")
            with self.assertRaisesRegex(ValueError, "link-free"):
                pack.build(prefix, root / "c")


if __name__ == "__main__":
    unittest.main()
