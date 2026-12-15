#!/usr/bin/env -S python3 -B
"""HumanEval through Orbit adapter protocol 1 (fixed input; design §7.7).

Identity: openai/human-eval commit 312c5e5 data `HumanEval.jsonl.gz` (sha256 below), 164 problems. A trial is one
problem: the subject sees only the prompt (signature + docstring) and returns a completion; the verify Run executes
the upstream check program (`prompt + completion + test + check(entry_point)`, 3 s like `evaluate_functional_correctness`)
with no network. pass@1 per trial; seeds are repeated samples.

Methods: `oracle` (canonical solution), `empty` (empty completion), `external` (an OpenAI-compatible chat model:
config `model`, `baseUrl`; key from passEnv `OPENAI_API_KEY`; temperature from config, default 0).
The separate `variant=text` registration accepts a source candidate in place of a chat model.
"""

import gzip
import hashlib
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "sdk"))
from orbit_bench import invalid, main as protocol_main, valid  # noqa: E402
from orbit_bench.batch import text_input  # noqa: E402

HERE = Path(__file__).resolve().parent
DATA = "HumanEval.jsonl.gz"
DATA_SHA256 = "b796127e635a67f93fb35c04f4cb03cf06f38c8072ee7cee8833d7bee06979ef"
UPSTREAM = "openai/human-eval@312c5e5532f0e0470bf47f77a6243e02a61da530"
IMAGE = "python:3.11-slim@sha256:e88e9763f943ec1834f992a4b51e0f24500486803e8bc534e5767af9ea65f6ce"
TIMEOUT_SEC = 3.0

CAPABILITIES = {
    "identity": {"id": "humaneval", "name": "HumanEval", "version": "312c5e5"},
    "taxonomy": {
        "domains": ["software"], "taskTypes": ["implementation"],
        "modalities": ["text"], "interfaces": ["response"],
        "platforms": ["software-system"], "world": ["controlled"],
        "feedback": ["none"], "participants": [],
        "scoringEvidence": ["artifact"], "scoringMethods": ["execution-test"],
    },
    "methods": ["oracle", "empty", "external"],
    "scoreKind": "binary",
    "rescore": "evidence",
    # The empty completion leaves the signature's body empty: a syntax error, so it fails every test.
    "calibration": {"empty": "min", "oracle": "max", "repeat": "exact"},
    "conditions": {
        "Source": UPSTREAM,
        "Data": f"{DATA} sha256 {DATA_SHA256[:16]}…",
        "Subject sees": "the prompt only (signature and docstring); tests and solution stay hidden",
        "Check": f"upstream check program, {TIMEOUT_SEC:g} s per problem, no network",
        "Metric": "pass@1 per trial; seeds are repeated samples",
    },
}


def problems(req):
    path = Path(req["benchmark"]["path"]) / DATA
    raw = path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != DATA_SHA256:
        raise ValueError(f"{path} is not the pinned HumanEval data (sha256 differs)")
    return {p["task_id"]: p for p in map(json.loads, gzip.decompress(raw).decode().splitlines())}


def problem(req):
    p = problems(req).get(req["trial"]["task"])
    if p is None:
        raise ValueError(f"unknown task {req['trial']['task']}")
    return p


def text_variant(req):
    variant = req["benchmark"].get("config", {}).get("variant", "model")
    if variant not in ("text", "model"):
        raise ValueError("HumanEval variant must be model or text")
    return variant == "text"


def tasks(req):
    text = text_variant(req)
    rows = [{"id": k, "title": p["entry_point"], "supported": True, "reason": None,
             "tags": {"suite": "HumanEval"}, **({"public": {"prompt": p["prompt"]}} if text else {})}
            for k, p in problems(req).items()]
    sdk = HERE.parents[1] / "sdk/orbit_bench"
    files = [HERE / "adapter.py", HERE / "subject.py", HERE / "check.py", Path(req["benchmark"]["path"]) / DATA,
             sdk / "__init__.py", sdk / "protocol.py", sdk / "batch.py"]
    result = {"tasks": rows, "capabilities": CAPABILITIES,
              "contentFiles": {"shared": [str(p.absolute()) for p in files]},
              "metrics": [{"name": "pass", "label": "pass@1", "unit": "%", "primary": True}]}
    if text:
        result["capabilities"] = {
            **CAPABILITIES,
            "identity": {**CAPABILITIES["identity"], "variant": "text"},
            "candidateProtocol": "orbit.candidate/1", "candidateInputKind": "text", "candidateRequired": True,
            "conditions": {**CAPABILITIES["conditions"],
                           "Subject": "Source candidate, one public Python prefix and one continuation per trial"},
        }
        result["official"] = {"name": "HumanEval pass@1", "metric": "pass", "unit": "task", "errors": "exclude"}
    return result


def solve(req):
    t = req["trial"]
    p = problem(req)
    method = t["method"]
    agent = method["agent"]
    if agent not in ("oracle", "empty", "external"):
        raise ValueError("HumanEval accepts a single completion per problem")
    text = text_variant(req)
    if method.get("candidate") and not text:
        raise ValueError("HumanEval source candidates require a separate variant=text registration")
    if agent == "external" and text:
        if not method.get("candidate"):
            raise ValueError("HumanEval variant=text requires a source candidate")
        return {"spec": {
            "image": IMAGE, "workdir": "/tmp", "network": True,
            "resources": {"cpus": 1, "memGB": 1, "gpus": 0}, "timeoutMin": t.get("timeoutMin") or 5,
            "agentTask": {
                "input": text_input([{"id": p["task_id"], "prompt": p["prompt"]}]),
                "instruction": "Complete the Python prefix. Return only the continuation with indentation, "
                               "without fences or the original prompt. Write $ORBIT_OUTPUT/answers.json "
                               "as a JSON object mapping the question ID to the completion string.",
            },
        }}
    staging = Path(t["staging"]) / "solve"
    staging.mkdir(parents=True, exist_ok=True)
    visible = {"task_id": p["task_id"], "prompt": p["prompt"]}
    if agent == "oracle":
        visible["completion"] = p["canonical_solution"]
    (staging / "problem.json").write_text(json.dumps(visible))
    spec = {
        "image": IMAGE,
        "command": ["python", "/orbit-adapter/subject.py", agent, "/orbit-adapter/problem.json"],
        "mounts": [{"source": str(HERE / "subject.py"), "target": "/orbit-adapter/subject.py", "mode": "ro"},
                   {"source": str(staging / "problem.json"), "target": "/orbit-adapter/problem.json", "mode": "ro"}],
        "resources": {"cpus": 1, "memGB": 1, "gpus": 0},
        "network": agent == "external",
        "timeoutMin": t.get("timeoutMin") or 5,
    }
    if agent == "external":
        cfg = method.get("config") or {}
        if not cfg.get("model") or not cfg.get("baseUrl"):
            raise ValueError("external methods need config model and baseUrl (key: passEnv OPENAI_API_KEY)")
        spec["env"] = {"ORBIT_MODEL": cfg["model"], "ORBIT_BASE_URL": cfg["baseUrl"],
                       "ORBIT_TEMPERATURE": cfg.get("temperature", "0")}
    return {"spec": spec}


def verify(req):
    t = req["trial"]
    p = problem(req)
    staging = Path(t["staging"]) / "verify"
    staging.mkdir(parents=True, exist_ok=True)
    (staging / "problem.json").write_text(json.dumps(p))
    submission = "answers.json" if t["method"].get("candidate") else "completion.json"
    return {"spec": {
        "image": IMAGE,
        "command": ["python", "/orbit-adapter/check.py", "/orbit-adapter/problem.json", "/solve/" + submission,
                    str(TIMEOUT_SEC)],
        "mounts": [{"source": str(HERE / "check.py"), "target": "/orbit-adapter/check.py", "mode": "ro"},
                   {"source": str(staging / "problem.json"), "target": "/orbit-adapter/problem.json", "mode": "ro"},
                   {"source": req["solve"]["output"], "target": "/solve", "mode": "ro"}],
        "network": False, "resources": {"cpus": 1, "memGB": 1, "gpus": 0}, "timeoutMin": 2,
    }}


def score(req):
    out = Path(req["verify"]["output"]) / "result.json"
    candidate = req["trial"]["method"].get("candidate")
    submission = "answers.json" if candidate else "completion.json"
    review = {"files": [{"label": "Submission", "phase": "solve", "kind": "json", "path": submission},
                        {"label": "Check", "phase": "verify", "kind": "json", "path": "result.json"}],
              "items": [], "details": {}}
    try:
        r = json.loads(out.read_text())
    except (OSError, ValueError):
        if not candidate and not (Path(req["solve"]["output"]) / submission).is_file():
            return invalid("model_unavailable", "the solve run produced no completion", review=review) \
                if req["trial"]["method"]["agent"] == "external" else invalid("scorer_error", "no completion",
                                                                               review=review)
        return invalid("scorer_error", "the check produced no result", review=review)
    if not isinstance(r, dict) or r.get("task_id") != req["trial"]["task"]:
        return invalid("scorer_error", "the check result is for another problem", review=review)
    if candidate and isinstance(r.get("submission_error"), str):
        return invalid("sample_rejected", r["submission_error"], review=review)
    result = r.get("result")
    if not isinstance(result, str) or (result not in ("passed", "timed out") and not result.startswith("failed: ")):
        return invalid("scorer_error", "malformed check result", review=review)
    if candidate:
        review["files"].append({"label": "Completion", "phase": "verify", "kind": "json", "path": "completion.json"})
    review["details"] = {"result": r["result"]}
    passed, _, why = str(r["result"]).partition(": ")
    review["items"] = [{"criterion": "The completion passes the problem's unit tests", "type": "test",
                        "score": 1 if passed == "passed" else 0, "maxScore": 1,
                        **({"reasoning": why or passed} if passed != "passed" else {})}]
    return valid(1.0 if r["result"] == "passed" else 0.0, metrics={"pass": 100.0 if r["result"] == "passed" else 0.0},
                 review=review)


if __name__ == "__main__":
    sys.exit(protocol_main(tasks, solve, verify, score))
