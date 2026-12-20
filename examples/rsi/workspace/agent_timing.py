"""Best-effort per-call timings in the dedicated workspace solver interpreter."""
import asyncio
from contextlib import contextmanager, ExitStack
from functools import wraps
import importlib
import json
import math
import os
import re
from pathlib import Path
import runpy
import subprocess
import sys
import threading
import time
from urllib.parse import urlsplit
import uuid

MAX_CALLS = 4096
MAX_BYTES = 2 * 1024 * 1024
REQUEST_ID = "X-Orbit-Request-Id"
GATEWAY_MS = "X-Orbit-Gateway-Ms"


_INTEGER_HEADERS = {
    "Input-Tokens": "inputTokens", "Output-Tokens": "outputTokens",
    "Running": "running", "Waiting": "waiting",
}
_FLOAT_HEADERS = {
    "Gateway-Ms": "gatewayMs", "TTFT-Ms": "ttftMs", "TPOT-Ms": "tpotMs",
    "KV-Cache-Pct": "kvCachePct", "GPU-Pct": "gpuPct",
}


def _gateway_fields(row, headers):
    if headers.get(REQUEST_ID) != row["callId"]:
        return
    endpoint = headers.get("X-Orbit-Endpoint")
    if isinstance(endpoint, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,31}", endpoint):
        row["endpoint"] = endpoint
    for suffix, name in _INTEGER_HEADERS.items():
        raw = headers.get("X-Orbit-" + suffix)
        if isinstance(raw, str) and re.fullmatch(r"[0-9]{1,16}", raw) and int(raw) < 2**31:
            row[name] = int(raw)
    for suffix, name in _FLOAT_HEADERS.items():
        raw = headers.get("X-Orbit-" + suffix)
        if not isinstance(raw, str) or len(raw) > 32:
            continue
        try:
            number = float(raw)
        except (ValueError, OverflowError):
            continue
        if not math.isfinite(number) or number < 0:
            continue
        if (name.endswith("Pct") and number > 100) or (
            name.endswith("Ms") and number > row["durationMs"] + 1
        ):
            continue
        row[name] = number


class Recorder:
    def __init__(self, home):
        self.lock = threading.Lock()
        self.count = self.size = self.active = 0
        self.first_attempts = self.models = self.tools = 0
        self.partial = False
        owner = home.stat()
        self.fd = os.open(home / "orbit-timing.jsonl",
                          os.O_CREAT | os.O_EXCL | os.O_APPEND | os.O_WRONLY, 0o600)
        try:
            os.fchmod(self.fd, 0o600)
            if os.geteuid() == 0 and owner.st_uid != 0:
                os.fchown(self.fd, owner.st_uid, owner.st_gid)
        except BaseException:
            os.close(self.fd)
            raise

    def _append(self, row):
        data = (json.dumps(row, separators=(",", ":"), allow_nan=False) + "\n").encode()
        if self.size + len(data) > MAX_BYTES or os.write(self.fd, data) != len(data):
            self.partial = True
            return False
        self.size += len(data)
        return True

    def begin(self, kind):
        try:
            with self.lock:
                if self.fd is None or self.count + self.active >= MAX_CALLS:
                    self.partial = True
                    return None
                row = {"kind": kind, "callId": uuid.uuid4().hex, "startMs": time.time_ns() // 1_000_000}
                start = time.monotonic_ns()
                if not self._append({"kind": "begin", "activity": kind, "callId": row["callId"],
                                     "startMs": row["startMs"]}):
                    return None
                self.active += 1
                return row, start
        except Exception:
            self.partial = True
            return None

    def finish(self, call, error=None, *, response=None, code=0):
        if call is None:
            return
        try:
            row, start = call
            elapsed = time.monotonic_ns() - start
            row.update(endMs=max(row["startMs"], time.time_ns() // 1_000_000),
                       durationMs=max(0, elapsed) / 1_000_000)
            if isinstance(error, (asyncio.CancelledError, KeyboardInterrupt, SystemExit)):
                outcome = "cancelled"
            elif isinstance(error, (TimeoutError, subprocess.TimeoutExpired)) or (
                error is not None and (type(error).__name__.endswith("Timeout") or
                                       type(error).__name__ == "TimeoutException")
            ):
                outcome = "timeout"
            elif error is not None or code or (response is not None and response.status_code >= 400):
                outcome = "error"
            else:
                outcome = "ok"
            row["outcome"] = outcome
            if response is not None:
                _gateway_fields(row, response.headers)
            with self.lock:
                self.active -= 1
                if self.fd is not None and self._append(row):
                    self.count += 1
                    if row["kind"] == "model":
                        self.models += 1
                        self.first_attempts += "attempt" not in row
                    elif row["kind"] == "tool":
                        self.tools += 1
                    if self.count >= MAX_CALLS:
                        self.partial = True
        except Exception:
            self.partial = True

    def verify_loop(self, path):
        # A changed candidate may emit native actions outside the instrumented APIs.
        try:
            if path.is_symlink() or not path.is_file() or path.stat().st_size > 16 * 1024 * 1024:
                self.partial = True
                return
            models = tools = 0
            with path.open() as stream:
                for line in stream:
                    if not line.strip():
                        continue
                    event = json.loads(line)
                    models += "reply" in event
                    tools += "command" in event
                    if "usage" in event:
                        usage = event["usage"]
                        if self.models < usage.get("calls", 0) + usage.get("retries", 0):
                            self.partial = True
            if self.first_attempts < models or self.tools < tools:
                self.partial = True
        except Exception:
            self.partial = True

    def verify_mini(self, result):
        try:
            messages = result["messages"]
            replies = sum(msg.get("role") == "assistant" for msg in messages)
            tools = sum(msg.get("role") == "tool" for msg in messages)
            if self.first_attempts < max(replies, len(result["usage"])) or self.tools < tools:
                self.partial = True
        except Exception:
            self.partial = True

    def close(self, success):
        with self.lock:
            try:
                if success and not self.partial and not self.active:
                    self._append({"kind": "complete", "count": self.count})
            except Exception:
                pass
            finally:
                try:
                    os.close(self.fd)
                except OSError:
                    pass
                self.fd = None


def _endpoint(url):
    parts = urlsplit(str(url))
    return (parts.scheme, parts.hostname, parts.port or (443 if parts.scheme == "https" else 80),
            parts.path.rstrip("/"))


def _retry_hooks(recorder, stack, runtime, entry):
    # Both solvers set SDK max_retries=0. Read only the known retry loop's
    # counter. A new logical turn restarts it even after an HTTP error.
    if runtime is None:
        counters = {(str(entry), "_call_openai"): ("attempt", 1)}
    else:
        counters = {(runtime.__file__, "run"): ("_attempt", 0)}
        llm = getattr(runtime, "llm", None)
        if getattr(llm, "__file__", None):
            counters[(llm.__file__, "text")] = ("attempt", 0)

    def attempt(frame, *, direct=False):
        for _ in range(40):
            code = frame.f_code
            key = (code.co_filename, code.co_name)
            if key in counters:
                name, offset = counters[key]
                index = frame.f_locals.get(name)
                if type(index) is int and 1 <= index + offset <= MAX_CALLS:
                    return index + offset
                break
            if direct or frame.f_back is None or code.co_name == "_dispatch":
                break
            frame = frame.f_back
        return None

    def backoff():
        # Measure only the solver's own exception handler, never tool sleeps.
        try:
            if sys.exc_info()[0] is not None and attempt(sys._getframe(2), direct=True):
                return recorder.begin("backoff")
        except Exception:
            recorder.partial = True
        return None

    if runtime is None:
        sleep = time.sleep

        @wraps(sleep)
        def measured(*args, **kwargs):
            call = backoff()
            try:
                result = sleep(*args, **kwargs)
            except BaseException as error:
                recorder.finish(call, error)
                raise
            recorder.finish(call)
            return result

        _patch(stack, time, "sleep", measured)
    else:
        sleep = asyncio.sleep

        @wraps(sleep)
        async def measured(*args, **kwargs):
            call = backoff()
            try:
                result = await sleep(*args, **kwargs)
            except BaseException as error:
                recorder.finish(call, error)
                raise
            recorder.finish(call)
            return result

        _patch(stack, asyncio, "sleep", measured)
    return attempt


def _model_hooks(recorder, stack, attempt):
    scheme, host, port, path = _endpoint(os.environ["SOLVER_BASE_URL"])
    prefix = path or "/v1"
    allowed = {(scheme, host, port, prefix + suffix)
               for suffix in ("/chat/completions", "/responses")}

    def start(request, kwargs):
        try:
            if request.method != "POST" or _endpoint(request.url) not in allowed:
                return None
            if kwargs.get("stream"):
                recorder.partial = True
                return None
            call = recorder.begin("model")
            if call is not None:
                row = call[0]
                request.headers[REQUEST_ID] = row["callId"]
                application = attempt(sys._getframe(1))
                if application and application > 1:
                    row["attempt"] = application
                retries = request.headers.get("x-stainless-retry-count", "")
                if retries.isascii() and retries.isdecimal() and len(retries) <= 4 and 0 < int(retries) < MAX_CALLS:
                    row["attempt"] = max(row.get("attempt", 1), int(retries) + 1)
            return call
        except Exception:
            recorder.partial = True
            return None

    def sync(send):
        @wraps(send)
        def measured(client, request, *args, **kwargs):
            call = start(request, kwargs)
            try:
                response = send(client, request, *args, **kwargs)
            except BaseException as error:
                recorder.finish(call, error)
                raise
            recorder.finish(call, response=response)
            return response

        return measured

    def asynchronous(send):
        @wraps(send)
        async def measured(client, request, *args, **kwargs):
            call = start(request, kwargs)
            try:
                response = await send(client, request, *args, **kwargs)
            except BaseException as error:
                recorder.finish(call, error)
                raise
            recorder.finish(call, response=response)
            return response

        return measured

    patched = set()
    for name in ("httpx", "httpx2"):
        try:
            module = importlib.import_module(name)
        except ImportError:
            continue
        for cls, wrapper in ((module.Client, sync), (module.AsyncClient, asynchronous)):
            if cls not in patched:
                patched.add(cls)
                _patch(stack, cls, "send", wrapper(cls.send))
    if not patched:
        recorder.partial = True


def _patch(stack, obj, name, value):
    stack.callback(setattr, obj, name, getattr(obj, name))
    setattr(obj, name, value)


def _mini_tools(recorder, stack, runtime):
    dispatch = runtime._dispatch

    @wraps(dispatch)
    async def measured(*args, **kwargs):
        call = recorder.begin("tool")
        try:
            value = await dispatch(*args, **kwargs)
        except BaseException as error:
            recorder.finish(call, error)
            raise
        name = args[0] if args else kwargs.get("name")
        code, error = 0, None
        if name == "shell" and isinstance(value, str):
            try:
                result = json.loads(value)
                if isinstance(result, dict):
                    if result.get("timed_out") is True:
                        error = TimeoutError()
                    if type(result.get("exit_code")) is int:
                        code = result["exit_code"]
            except (ValueError, RecursionError):
                pass
        recorder.finish(call, error, code=code)
        return value

    _patch(stack, runtime, "_dispatch", measured)


def _loop_tools(recorder, stack, entry):
    # subprocess.run also uses Popen. Count the outermost completion only.
    run_code = subprocess.run.__code__

    class TimedPopen(subprocess.Popen):
        def __init__(self, args, *other, **kwargs):
            shell = kwargs.get("shell") or (
                isinstance(args, (list, tuple)) and len(args) >= 3 and
                args[1] in ("-c", "-lc", "-ec", "-exc")
            )
            caller = sys._getframe(1)
            self._orbit_run = caller.f_code is run_code
            if self._orbit_run:
                caller = caller.f_back
            direct = caller is not None and caller.f_code.co_filename == str(entry)
            self._orbit_call = recorder.begin("tool") if shell or direct else None
            self._orbit_measuring = False
            try:
                super().__init__(args, *other, **kwargs)
            except BaseException as error:
                recorder.finish(self._orbit_call, error)
                self._orbit_call = None
                raise

        def _observe(self, method, *args, **kwargs):
            if self._orbit_measuring or self._orbit_call is None:
                return method(*args, **kwargs)
            self._orbit_measuring = True
            try:
                value = method(*args, **kwargs)
            except subprocess.TimeoutExpired as error:
                # run() kills on timeout. Direct Popen callers can keep polling.
                if self._orbit_run:
                    recorder.finish(self._orbit_call, error)
                    self._orbit_call = None
                raise
            except BaseException as error:
                recorder.finish(self._orbit_call, error)
                self._orbit_call = None
                raise
            else:
                if self.returncode is not None:
                    recorder.finish(self._orbit_call, code=self.returncode)
                    self._orbit_call = None
                return value
            finally:
                self._orbit_measuring = False

        def wait(self, *args, **kwargs):
            return self._observe(super().wait, *args, **kwargs)

        def communicate(self, *args, **kwargs):
            return self._observe(super().communicate, *args, **kwargs)

        def poll(self):
            return self._observe(super().poll)

    _patch(stack, subprocess, "Popen", TimedPopen)


@contextmanager
def capture(home, runtime=None, *, entry=None):
    if os.environ.get("SOLVER_TIMING") == "0":
        yield
        return
    try:
        recorder = Recorder(home)
    except Exception:
        yield
        return
    success = False
    try:
        with ExitStack() as stack:
            try:
                attempt = _retry_hooks(recorder, stack, runtime, entry)
                _model_hooks(recorder, stack, attempt)
            except Exception:
                recorder.partial = True
            try:
                if runtime is None:
                    _loop_tools(recorder, stack, entry)
                else:
                    _mini_tools(recorder, stack, runtime)
            except Exception:
                recorder.partial = True
            yield recorder
            success = True
    finally:
        # These solvers require a model. A changed client may bypass the hooks.
        recorder.close(success and recorder.models > 0)


def main():
    # Preserve the original candidate's __main__, argv and import path.
    sys.argv.pop(0)
    entry = Path(sys.argv[0])
    home = Path(os.environ.get("SOLVER_HOME", entry.parent))
    trace = Path(os.environ.get("HG_TRACE_PATH", "trace.jsonl"))
    with capture(home, entry=entry) as recorder:
        sys.path[0] = str(entry.parent)
        try:
            runpy.run_path(str(entry), run_name="__main__")
        except SystemExit as error:
            if error.code not in (None, 0):
                raise
        if recorder is not None:
            recorder.verify_loop(trace)


if __name__ == "__main__":
    main()
