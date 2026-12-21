"""Offline integration control. Only a loopback fixture supplies model responses."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import unittest

STUDY = os.environ.get("ORBIT_MINISWE_FIXTURE")


class Endpoint(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append(request)
        if self.path != "/v1/chat/completions" or self.headers.get("Authorization") != "Bearer fixture-key":
            self.send_error(401)
            return
        last = request["messages"][-1]
        cmd = "echo COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT"
        if last["role"] == "user":
            cmd = ('test -z "$HG_AGENT_API_KEY$SOLVER_API_KEY$HG_IMPROVER_API_KEY" && '
                   'echo checked > fixture.txt && echo ok')
        message = {"role": "assistant", "reasoning_content": "fixture-private", "content": None,
                   "tool_calls": [{"type": "function", "id": "call-" + str(len(self.server.requests)),
                                   "function": {"name": "bash", "arguments": json.dumps({"command": cmd})}}]}
        data = json.dumps({"model": "fixture", "id": "response", "created": 1, "object": "chat.completion",
                           "choices": [{"index": 0, "message": message, "finish_reason": "tool_calls"}],
                           "usage": {"prompt_tokens": 4, "completion_tokens": 2, "total_tokens": 6,
                                     "prompt_cache_hit_tokens": 1}}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


@unittest.skipUnless(STUDY, "Set ORBIT_MINISWE_FIXTURE to a prepared runtime with h0 and editor")
class MiniSWEIntegration(unittest.TestCase):
    def test_solver_editor_and_api_failure(self):
        root = Path(STUDY).resolve()
        server = ThreadingHTTPServer(("127.0.0.1", 0), Endpoint)
        server.requests = []
        self.addCleanup(server.server_close)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        url = f"http://127.0.0.1:{server.server_port}/v1"
        with tempfile.TemporaryDirectory() as d:
            work = Path(d)
            home = work / "solver"
            shutil.copytree(root / "h0", home)
            template = home / "runtime/minisweagent/config/mini.yaml"
            template.write_text(template.read_text().replace("Please solve this issue", "Edited task"))
            env = dict(PATH="/usr/bin:/bin", LANG="C.UTF-8", HOME=d, SOLVER_HOME=str(home),
                       SOLVER_BASE_URL=url, SOLVER_MODEL="fixture", SOLVER_VERSION="2.4.6",
                       SOLVER_API_KEY="fixture-key", SOLVER_TURNS="2", SOLVER_MAX_TOKENS="123")
            command = [root / "runtime/orbit-workspace", "miniswe", "--", "test"]
            subprocess.run(command, env=env, cwd=work, check=True, timeout=60)
            self.assertEqual(len(server.requests), 2)
            self.assertIn("Edited task", server.requests[0]["messages"][1]["content"])
            self.assertEqual(server.requests[1]["messages"][-2]["reasoning_content"], "fixture-private")
            self.assertEqual(server.requests[1]["max_tokens"], 123)
            self.assertEqual(server.requests[1]["messages"][-1]["tool_call_id"], "call-1")
            self.assertEqual((work / "fixture.txt").read_text(), "checked\n")
            self.assertFalse((work / "trace.jsonl").exists())
            payload = (home / "orbit-trajectory.json").read_text()
            self.assertNotIn("fixture-private", payload)
            self.assertNotIn("fixture-key", payload)
            trajectory = json.loads(payload)
            self.assertEqual(trajectory["agent"]["name"], "miniswe")
            self.assertEqual(trajectory["final_metrics"]["total_prompt_tokens"], 8)
            self.assertEqual(trajectory["final_metrics"]["total_completion_tokens"], 4)
            self.assertEqual(trajectory["final_metrics"]["extra"]["stop_reason"], "Submitted")
            self.assertEqual(trajectory["steps"][1]["observation"]["results"][0]["content"], "ok\n")
            timing = [json.loads(line) for line in (home / "orbit-timing.jsonl").read_text().splitlines()]
            self.assertEqual(timing[-1], {"kind": "complete", "count": 4})
            edit = work / "edit"
            edit.mkdir()
            result = subprocess.run([root / "editor/mini", "--improve", "--model", "fixture",
                                     "--base-url", url, "--", "edit"],
                                    env=dict(PATH=env["PATH"], HOME=d, HG_IMPROVER_API_KEY="fixture-key"),
                                    cwd=edit, text=True, capture_output=True, check=True, timeout=45)
            self.assertEqual((edit / "fixture.txt").read_text(), "checked\n")
            self.assertEqual(result.stdout.count("miniswe-usage "), 2)
            self.assertIn("miniswe-exit Submitted", result.stdout)
            self.assertIn("HarnessGrad CLI improver", server.requests[2]["messages"][0]["content"])
            self.assertIn("31 turns left", server.requests[3]["messages"][-1]["content"])
            self.assertNotIn("HarnessGrad CLI improver", server.requests[0]["messages"][0]["content"])
            self.assertNotIn("Edited task", server.requests[2]["messages"][1]["content"])
            failed = work / "failed"
            shutil.copytree(root / "h0", failed)
            result = subprocess.run(command, cwd=work, text=True, capture_output=True, timeout=60,
                                    env=dict(env, SOLVER_HOME=str(failed), SOLVER_API_KEY="invalid-token"))
            self.assertNotEqual(result.returncode, 0)
            self.assertNotIn("invalid-token", result.stderr)
            diagnostic = json.loads((failed / "orbit-trajectory.json").read_text())
            self.assertEqual([s["source"] for s in diagnostic["steps"]], ["user"])
            extra = diagnostic["final_metrics"]["extra"]
            self.assertEqual(extra["stop_reason"], "workspace_error")
            self.assertIn("AuthenticationError", extra["error"])
            self.assertNotIn("invalid-token", json.dumps(diagnostic))


if __name__ == "__main__":
    unittest.main()
