"""Versioned JSON boundary. Native values live only in payload/result."""
import hashlib
import importlib
import json
import os
from pathlib import Path
import re
import uuid

REQUEST_SCHEMA = "orbit.task/1"
RESULT_SCHEMA = "orbit.task-result/1"
RESULT_PATH = "task/result.json"
MAX_BYTES = 32 * 1024 * 1024


def encode(value):
    data = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"),
                      allow_nan=False).encode("utf-8")
    if len(data) > MAX_BYTES:
        raise ValueError("task JSON exceeds 32 MiB")
    return data


def digest(data):
    return hashlib.sha256(data).hexdigest()


def write_json(path, value):
    path = Path(path)
    data = encode(value)
    with path.open("xb") as stream:
        os.chmod(path, 0o600)
        stream.write(data)
    return digest(data)


def load_callable(name):
    module, separator, symbol = name.partition(":")
    if not separator or not module or not symbol or "<" in symbol:
        raise ValueError("worker must be an importable module:callable")
    value = importlib.import_module(module)
    for part in symbol.split("."):
        value = getattr(value, part)
    if not callable(value):
        raise ValueError("worker is not callable")
    return value


def source_digest(root):
    root = Path(root)
    return digest(encode({str(p.relative_to(root)): digest(p.read_bytes())
                          for p in sorted(root.rglob("*.py"))
                          if "__pycache__" not in p.parts}))


def validate_request(value):
    if not isinstance(value, dict) or value.get("schema") != REQUEST_SCHEMA:
        raise ValueError("unsupported task schema")
    if set(value) != {"schema", "request_id", "adapter", "worker", "context", "payload", "sdk_sha256"}:
        raise ValueError("unexpected task fields")
    uuid.UUID(value["request_id"])
    if not re.fullmatch(r"[a-f0-9]{64}", value.get("sdk_sha256", "")):
        raise ValueError("invalid SDK digest")
    if not re.fullmatch(r"[\w.]+:[\w.]+", value.get("worker", "")):
        raise ValueError("worker must be module:callable")
    context = value.get("context", {})
    if not isinstance(context, dict) or any(isinstance(v, (dict, list)) for v in context.values()):
        raise ValueError("context values must be JSON scalars")
    for key in ("experiment_id", "evaluation_id", "task_id", "attempt"):
        if not isinstance(context.get(key), str) or not context[key]:
            raise ValueError(f"task context requires nonempty {key}")
    if not isinstance(value.get("payload"), dict):
        raise ValueError("payload must be an object")
    if not isinstance(value.get("adapter"), str) or not value["adapter"]:
        raise ValueError("adapter must be nonempty")
    return value
