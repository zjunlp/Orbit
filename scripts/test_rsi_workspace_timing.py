"""Exercise workspace timing against local script fixtures. All HTTP clients are fakes."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1] / "examples" / "rsi" / "workspace"
SPEC = importlib.util.spec_from_file_location("workspace_timing", ROOT / "agent_timing.py")
timing = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(timing)

HTTPX = """
from types import SimpleNamespace

class Request:
    method = "POST"
    def __init__(self, url):
        self.url = url
        self.headers = {"x-stainless-retry-count": "0", "Authorization": "private-fixture"}

class Client:
    def send(self, request, *, stream=False):
        call_id = request.headers.get('X-Orbit-Request-Id')
        if request.url.startswith('https://other') or request.url.endswith('/models'):
            assert call_id is None
            return
        if request.headers.get('failure'):
            raise TimeoutError("private-fixture")
        assert call_id is not None
        return SimpleNamespace(status_code=200, headers={
            'X-Orbit-Request-Id': call_id,
            'X-Orbit-Gateway-Ms': '0',
        })

class AsyncClient:
    async def send(self, request):
        assert request.headers['X-Orbit-Request-Id']
        return SimpleNamespace(status_code=503, headers={
            'X-Orbit-Request-Id': 'mismatch',
            'X-Orbit-Gateway-Ms': '99',
        })
"""

LOOP = """
import json
from pathlib import Path
import subprocess
import sys
import httpx

assert Path(sys.argv[0]).name == 'candidate.py'
assert sys.argv[1] == '--task' and sys.argv[3] == '--workdir'
client = httpx.Client()
client.send(httpx.Request("https://other/v1/chat/completions"))
client.send(httpx.Request("https://model.test/v1/models"))
request = httpx.Request("https://model.test/v1/chat/completions")
request.headers["failure"] = "yes"
try:
    client.send(request)
except TimeoutError:
    pass
request.headers.pop("failure")
request.headers["x-stainless-retry-count"] = "1"
reply = client.send(request)
assert reply.status_code == 200
subprocess.run(["/bin/sh", "-c", "test -n private-fixture"], check=True)
proc = subprocess.Popen(["/bin/sh", "-c", "exit 7"], stdout=subprocess.PIPE)
proc.communicate(timeout=5)
assert proc.wait() == proc.poll() == 7
try:
    subprocess.run(["/bin/sh", "-c", "exec sleep 3"], timeout=.05)
except subprocess.TimeoutExpired:
    pass
try:
    subprocess.Popen(["/missing/binary", "-c", "never"])
except FileNotFoundError:
    pass
Path("trace.jsonl").write_text(json.dumps({"step": 1, "reply": "ok"}))
"""

MINI = """
import asyncio
import httpx2 as httpx

async def _dispatch(name, args, context):
    if name == "fail":
        raise RuntimeError("private-fixture")
    if name == "cancel":
        raise asyncio.CancelledError()
    await asyncio.sleep(.001)
    return "private-fixture"

async def run(**kwargs):
    request = httpx.Request("https://model.test/v1/responses")
    reply = await httpx.AsyncClient().send(request)
    assert reply.status_code == 503
    assert await _dispatch("shell", {}, None) == "private-fixture"
    try:
        await _dispatch("fail", {}, None)
    except RuntimeError:
        pass
    try:
        await _dispatch("cancel", {}, None)
    except asyncio.CancelledError:
        pass
    return dict(messages=[{"role": "assistant", "content": "answer"}],
                usage=[], stop_reason="completed")
"""


class TimingTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        self.timing = self.home / "orbit-timing.jsonl"
        self.env = dict(
            PATH=os.environ["PATH"], PYTHONPATH=str(self.home),
            SOLVER_HOME=str(self.home), SOLVER_MODEL="fake-model", SOLVER_VERSION="fixture",
            SOLVER_TURNS="5", SOLVER_MAX_TOKENS="10",
            SOLVER_BASE_URL="https://model.test/v1/", SOLVER_API_KEY="private-fixture",
        )

    def launch(self, family, source):
        (self.home / "httpx.py").write_text(HTTPX)
        (self.home / "httpx2.py").write_text(HTTPX)
        if family == "loop":
            (self.home / "harness.json").write_text(json.dumps({"entrypoint": "candidate.py"}))
            (self.home / "candidate.py").write_text(source)
        else:
            runtime = self.home / "runtime"
            runtime.mkdir()
            (runtime / "__init__.py").touch()
            (runtime / "agent.py").write_text(source)
        result = subprocess.run(
            [sys.executable, "-B", str(ROOT / "agent.py"), family, "--", "private-fixture"],
            cwd=self.home, env=self.env, capture_output=True, text=True, timeout=15,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.home / "orbit-trajectory.json").is_file())

    def rows(self):
        text = self.timing.read_text()
        self.assertNotIn("private-fixture", text)
        self.assertNotIn("fake-model", text)
        self.assertNotIn("model.test", text)
        self.assertEqual(self.timing.stat().st_mode & 0o777, 0o600)
        rows = [json.loads(line) for line in text.splitlines()]
        marker = rows.pop()
        begins = [r for r in rows if r["kind"] == "begin"]
        rows = [r for r in rows if r["kind"] != "begin"]
        self.assertEqual(marker, {"kind": "complete", "count": len(rows)})
        self.assertCountEqual(begins, [{"kind": "begin", "activity": row["kind"],
                                        "callId": row["callId"], "startMs": row["startMs"]}
                                       for row in rows])
        self.assertEqual(len(rows), len({row["callId"] for row in rows}))
        for row in rows:
            self.assertRegex(row["callId"], r"^[a-f0-9]{32}$")
            self.assertIs(type(row["startMs"]), int)
            self.assertIs(type(row["endMs"]), int)
            self.assertGreaterEqual(row["endMs"], row["startMs"])
            self.assertGreaterEqual(row["durationMs"], 0)
        return rows

    def test_loop_retries_shell_and_direct_popen_once_each(self):
        self.launch("loop", LOOP)
        rows = self.rows()
        self.assertEqual([row["kind"] for row in rows], ["model"] * 2 + ["tool"] * 4)
        self.assertEqual([row["outcome"] for row in rows],
                         ["timeout", "ok", "ok", "error", "timeout", "error"])
        self.assertNotIn("attempt", rows[0])
        self.assertEqual(rows[1]["attempt"], 2)
        self.assertEqual(rows[1]["gatewayMs"], 0)
        self.assertGreater(rows[4]["durationMs"], 20)

    def test_miniagent_failed_model_and_tool_outcomes(self):
        self.launch("miniagent", MINI)
        rows = self.rows()
        self.assertEqual([row["kind"] for row in rows], ["model", "tool", "tool", "tool"])
        self.assertEqual([row["outcome"] for row in rows], ["error", "ok", "error", "cancelled"])
        self.assertNotIn("gatewayMs", rows[0])

    def test_loop_retry_counters_reset_on_new_turn_and_only_backoff_sleeps_count(self):
        self.launch("loop", """
import httpx, json, subprocess, time
from pathlib import Path

def _call_openai(failures):
    for attempt in range(failures + 1):
        request = httpx.Request("https://model.test/v1/chat/completions")
        if attempt < failures:
            request.headers["failure"] = "yes"
        try:
            httpx.Client().send(request)
        except TimeoutError:
            if attempt == 0:
                time.sleep(.015)
            continue
        time.sleep(.001)
        return True

assert _call_openai(2) and _call_openai(0)
proc = subprocess.Popen(["/bin/sh", "-c", "sleep 0.10"])
try:
    proc.wait(timeout=.005)
except subprocess.TimeoutExpired:
    pass
assert proc.wait() == 0
subprocess.run(["/bin/true"], check=True)
events = [{"step": 0, "reply": "yes"}, {"step": 0, "command": "one"},
          {"step": 1, "reply": "yes"}, {"step": 1, "command": "two"},
          {"usage": {"calls": 2, "retries": 2}}]
Path("trace.jsonl").write_text(chr(10).join(map(json.dumps, events)))
""")
        rows = self.rows()
        self.assertEqual([r["kind"] for r in rows], [
            "model", "backoff", "model", "model", "model", "tool", "tool"])
        self.assertEqual([r.get("attempt", 1) for r in rows if r["kind"] == "model"], [1, 2, 3, 1])
        self.assertGreaterEqual(rows[1]["durationMs"], 10)
        self.assertGreaterEqual(rows[-2]["durationMs"], 80)
        self.assertEqual(rows[-2]["outcome"], "ok")

    def test_application_retry_in_miniagent_and_shell_result(self):
        self.launch("miniagent", """
import asyncio, httpx, json
async def _dispatch(name, args, ctx):
    await asyncio.sleep(.001)
    return json.dumps(args)
async def run(**kwargs):
    for turn in (1, 2):
        for _attempt in (1, 2):
            try:
                request = httpx.Request("https://model.test/v1/chat/completions")
                await httpx.AsyncClient().send(request)
                if _attempt == 1 and turn == 1:
                    raise ValueError("retry")
                break
            except ValueError:
                await asyncio.sleep(.012)
    for code, timed_out in [(0, False), (7, False), (-9, True)]:
        payload = {"exit_code": code, "timed_out": timed_out, "output": "private-fixture"}
        assert json.loads(await _dispatch("shell", payload, None)) == payload
    return dict(messages=[{"role": "assistant", "content": "answer"}]*2,
                usage=[], stop_reason="completed")
""")
        rows = self.rows()
        self.assertEqual([r["kind"] for r in rows], [
            "model", "backoff", "model", "model", "tool", "tool", "tool"])
        self.assertEqual([r.get("attempt", 1) for r in rows if r["kind"] == "model"], [1, 2, 1])
        self.assertGreaterEqual(rows[1]["durationMs"], 10)
        self.assertEqual([r["outcome"] for r in rows[-3:]], ["ok", "error", "timeout"])

    def test_missing_native_action_never_seals_the_run(self):
        self.launch("loop", """
import httpx, pathlib, json
httpx.Client().send(httpx.Request("https://model.test/v1/responses"))
rows = [{"step": 1, "reply": "yes"}, {"step": 1, "command": "unobserved"}]
pathlib.Path("trace.jsonl").write_text(chr(10).join(map(json.dumps, rows)))
""")
        self.assertEqual([json.loads(line)["kind"] for line in self.timing.read_text().splitlines()],
                         ["begin", "model"])

    def test_miniagent_missing_native_model_or_tool_does_not_seal(self):
        for messages in ([{"role": "assistant"}] * 2,
                         [{"role": "assistant"}, {"role": "tool"}]):
            with self.subTest(messages=messages):
                with tempfile.TemporaryDirectory() as tmp:
                    recorder = timing.Recorder(Path(tmp))
                    recorder.finish(recorder.begin("model"))
                    recorder.verify_mini({"messages": messages, "usage": []})
                    recorder.close(True)
                    self.assertTrue(recorder.partial)

    def test_gateway_metadata_is_correlated_validated_and_optional(self):
        recorder = timing.Recorder(self.home)
        headers = {
            "Endpoint": "gpu-2", "Input-Tokens": "10", "Output-Tokens": "0",
            "Running": "22", "Waiting": "0", "GPU-Pct": "100",
            "KV-Cache-Pct": "34.2", "TTFT-Ms": "1.5", "TPOT-Ms": "0.2",
        }
        good = {"X-Orbit-" + k: v for k, v in headers.items()}
        invalid = {
            **good, "X-Orbit-Endpoint": "private-fixture/path", "X-Orbit-Running": "-4",
            "X-Orbit-Waiting": "9007199254740992", "X-Orbit-Output-Tokens": "3.7",
            "X-Orbit-GPU-Pct": "101", "X-Orbit-KV-Cache-Pct": "nan",
            "X-Orbit-TTFT-Ms": "-4", "X-Orbit-TPOT-Ms": "inf",
        }
        for fields, match in [(good, True), (invalid, True), (good, False)]:
            call = recorder.begin("model")
            reply = SimpleNamespace(status_code=200, headers={
                timing.REQUEST_ID: call[0]["callId"] if match else "wrong", **fields})
            recorder.finish(call, response=reply)
        recorder.close(True)
        full, limited, missing = self.rows()
        expected = dict(endpoint="gpu-2", inputTokens=10, outputTokens=0, running=22, waiting=0,
                        gpuPct=100, kvCachePct=34.2, ttftMs=1.5, tpotMs=0.2)
        self.assertEqual({k: full[k] for k in expected}, expected)
        self.assertEqual(set(expected) & limited.keys(), {"inputTokens"})
        self.assertFalse(set(expected) & missing.keys())

    def test_pending_calls_have_start_records_even_after_interruption(self):
        recorder = timing.Recorder(self.home)
        active = [recorder.begin(kind) for kind in ("model", "tool", "backoff")]
        raw = self.timing.read_text()
        rows = [json.loads(line) for line in raw.splitlines()]
        self.assertEqual(rows, [{"kind": "begin", "activity": call[0]["kind"],
                                 "callId": call[0]["callId"], "startMs": call[0]["startMs"]}
                                for call in active])
        recorder.close(False)
        self.assertEqual(self.timing.read_text(), raw)

    def test_unobserved_model_is_not_a_measured_zero(self):
        self.launch("loop", """
import pathlib, subprocess
subprocess.run(["/bin/sh", "-c", "true"], check=True)
pathlib.Path("trace.jsonl").write_text('{"step": 1, "reply": "ok"}')
""")
        rows = [json.loads(line) for line in self.timing.read_text().splitlines()]
        self.assertEqual([row["kind"] for row in rows], ["begin", "tool"])

    def test_disabled_and_preexisting_sidecar_do_not_change_candidate_behavior(self):
        candidate = """
import pathlib, subprocess
subprocess.run(["/bin/sh", "-c", "true"], check=True)
pathlib.Path("trace.jsonl").write_text('{"step": 1, "reply": "ok"}')
"""
        self.env["SOLVER_TIMING"] = "0"
        self.launch("loop", candidate)
        self.assertFalse(self.timing.exists())
        self.env.pop("SOLVER_TIMING")
        (self.home / "orbit-trajectory.json").unlink()
        (self.home / "trace.jsonl").unlink()
        target = self.home / "never-overwrite"
        target.write_text("untouched")
        self.timing.symlink_to(target)
        self.launch("loop", candidate)
        self.assertEqual(target.read_text(), "untouched")

    def test_implausible_gateway_headers_preserve_the_measured_http_call(self):
        recorder = timing.Recorder(self.home)
        for value in ("9999999", "-1", "NaN", "inf", "not-a-number"):
            call = recorder.begin("model")
            reply = SimpleNamespace(status_code=200, headers={
                timing.REQUEST_ID: call[0]["callId"],
                timing.GATEWAY_MS: value,
            })
            recorder.finish(call, response=reply)
        recorder.close(True)
        rows = self.rows()
        self.assertEqual(len(rows), 5)
        self.assertTrue(all("gatewayMs" not in row and row["outcome"] == "ok" for row in rows))

    def test_short_calls_use_monotonic_duration_and_private_home_owner(self):
        with patch.object(os, "geteuid", return_value=0), \
             patch.object(os, "fchown") as transfer:
            recorder = timing.Recorder(self.home)
            directory = self.home.stat()
            if directory.st_uid != 0:
                transfer.assert_called_once_with(recorder.fd, directory.st_uid, directory.st_gid)
        with patch.object(timing.time, "time_ns", return_value=20_000_000), \
             patch.object(timing.time, "monotonic_ns", side_effect=[1, 12_346]):
            recorder.finish(recorder.begin("tool"))
        recorder.close(True)
        row, = self.rows()
        self.assertEqual((row["startMs"], row["endMs"], row["durationMs"]), (20, 20, .012345))

    def test_interruption_overflow_and_write_failure_do_not_claim_completeness(self):
        for fault in ("interrupted", "pending", "count", "size", "write"):
            with self.subTest(fault=fault), patch.object(timing, "MAX_CALLS", 1 if fault == "count" else 5):
                self.timing.unlink(missing_ok=True)
                recorder = timing.Recorder(self.home)
                recorder.finish(recorder.begin("tool"))
                second = recorder.begin("tool")
                if fault == "size":
                    with patch.object(timing, "MAX_BYTES", recorder.size + 1):
                        recorder.finish(second)
                if fault == "write":
                    with patch.object(os, "write", side_effect=OSError):
                        recorder.finish(second)
                recorder.close(fault != "interrupted")
                rows = self.timing.read_text().splitlines()
                kinds = [json.loads(line)["kind"] for line in rows]
                self.assertEqual(kinds[:2], ["begin", "tool"])
                self.assertEqual(kinds[2:], [] if fault == "count" else ["begin"])


if __name__ == "__main__":
    unittest.main()
