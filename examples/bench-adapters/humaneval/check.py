"""Upstream HumanEval check (human_eval/execution.py check_correctness): no network, own process, timeout."""
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile


def candidate_completion(path, task):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_size > 1024 * 1024:
        raise ValueError("expected an answers.json file of at most 1 MiB")
    answers = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(answers, dict) or list(answers) != [task] or not isinstance(answers[task], str):
        raise ValueError("expected one completion string keyed by the current task ID")
    answers[task].encode("utf-8")
    return {"task_id": task, "completion": answers[task]}


out = Path(os.environ.get("ORBIT_OUTPUT", "."))
problem = json.loads(Path(sys.argv[1]).read_text())
submission = Path(sys.argv[2])
if submission.name == "answers.json":
    try:
        completion = candidate_completion(submission, problem["task_id"])
    except (FileNotFoundError, ValueError, RecursionError) as exc:
        error = "missing answers.json" if isinstance(exc, FileNotFoundError) else "malformed answers.json"
        (out / "result.json").write_text(json.dumps({"task_id": problem["task_id"], "submission_error": error}))
        sys.exit(0)
    (out / "completion.json").write_text(json.dumps(completion))
else:
    completion = json.loads(submission.read_text())
timeout = float(sys.argv[3])
if completion.get("task_id") != problem["task_id"]:
    sys.exit("completion is for another problem")
program = (problem["prompt"] + completion["completion"] + "\n" + problem["test"] + "\n"
           + f"check({problem['entry_point']})")
with tempfile.TemporaryDirectory() as d:
    Path(d, "check.py").write_text(program)
    try:
        r = subprocess.run([sys.executable, "check.py"], cwd=d, capture_output=True, text=True, timeout=timeout)
        result = "passed" if r.returncode == 0 else "failed: " + (r.stderr.strip().splitlines() or ["error"])[-1][:200]
    except subprocess.TimeoutExpired:
        result = "timed out"
(out / "result.json").write_text(json.dumps({"task_id": problem["task_id"], "result": result}))
