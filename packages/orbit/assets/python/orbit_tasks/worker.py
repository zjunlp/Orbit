"""Trusted native adapter worker inside one ordinary Orbit process Run."""
import json
import os
from pathlib import Path
import signal
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path.cwd()))
from orbit_tasks.protocol import (MAX_BYTES, RESULT_SCHEMA, RESULT_PATH, digest, encode,
                                  load_callable, source_digest, validate_request)


def main():
    path = Path(sys.argv[1])
    raw = path.read_bytes()
    if len(raw) > MAX_BYTES or digest(raw) != sys.argv[2]:
        raise ValueError("task input changed since submission")
    request = validate_request(json.loads(raw))
    if source_digest(Path(__file__).parent) != request["sdk_sha256"]:
        raise ValueError("adapter SDK changed since submission")
    receipt = {"schema": RESULT_SCHEMA, "run_id": os.environ["ORBIT_RUN_ID"],
               "request_id": request["request_id"], "input_sha256": digest(raw),
               "adapter": request["adapter"], "context": request["context"],
               "status": "error", "result": None, "error": None}
    destination = Path(os.environ["ORBIT_OUTPUT"]) / RESULT_PATH
    destination.parent.mkdir(parents=True, exist_ok=True)

    def interrupted(signum, _frame):
        raise KeyboardInterrupt(f"task stopped by signal {signum}")

    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, interrupted)
    code = 2
    try:
        result = load_callable(request["worker"])(request["payload"], {
            "directory": str(path.parent), "run_id": receipt["run_id"],
            "context": request["context"], "cpus": float(os.environ["ORBIT_RUN_CPUS"]),
            "mem_gb": float(os.environ["ORBIT_RUN_MEM_GB"]),
        })
        if not isinstance(result, dict):
            raise TypeError("adapter worker must return a JSON object")
        encode(result)
        receipt.update(status="completed", result=result)
        code = 0
    except BaseException as exc:
        receipt["error"] = f"{type(exc).__name__}: {exc}"
        print(receipt["error"], file=sys.stderr)
        code = 130 if isinstance(exc, KeyboardInterrupt) else 2
    finally:
        pending = destination.with_suffix(".tmp")
        pending.write_bytes(encode(receipt))
        os.chmod(pending, 0o600)
        pending.replace(destination)
    return code


if __name__ == "__main__":
    raise SystemExit(main())
