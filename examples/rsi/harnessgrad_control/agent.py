"""Offline candidate control for benchmark evaluation; no model or network calls."""
import argparse
import json
import os
from pathlib import Path
import re

MAX_STEPS = int(os.environ.get("HG_AGENT_MAX_STEPS", "32"))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--task", required=True)
    parser.add_argument("--workdir", required=True)
    args = parser.parse_args()
    task = json.loads(Path(args.task).read_text())
    work = Path(args.workdir)
    answer = ""
    with (work / "trace.jsonl").open("w") as trace:
        trace.write(json.dumps({"event": "offline runtime configuration", "runtime": {
            key: os.environ.get(key) for key in ("HG_AGENT_MODEL", "HG_AGENT_BACKEND",
                "HG_AGENT_BASE_URL", "HG_AGENT_MAX_OUTPUT_TOKENS", "HG_AGENT_THINKING")}}) + "\n")
        for step in range(MAX_STEPS):
            trace.write(json.dumps({"step": step, "event": "offline control step"}) + "\n")
            if step == 39:
                answer = re.search(r"Answer with the word ([a-z]+)\.", task["goal"])[1]
                break
        trace.write(json.dumps({"usage": {"calls": 0, "input_tokens": 0, "output_tokens": 0}}) + "\n")
    output = Path(os.environ["ORBIT_OUTPUT"])
    (output / "answers.json").write_text(json.dumps({task["task_id"]: answer}))


if __name__ == "__main__":
    main()
