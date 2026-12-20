"""Run a frozen Loop, MiniSWE or MiniAgent workspace bundle and emit its native actions as ATIF."""
import argparse
import asyncio
from contextlib import nullcontext
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import uuid


def step(steps, source, message):
    row = {"step_id": len(steps) + 1, "source": source, "message": message or ""}
    steps.append(row)
    return row


def call(row, identity, function, arguments):
    row.setdefault("tool_calls", []).append({
        "tool_call_id": identity, "function_name": function, "arguments": arguments,
    })


def observe(row, identity, output):
    row.setdefault("observation", {"results": []})["results"].append({
        "source_call_id": identity, "content": output,
    })


def loop_steps(events):
    steps, turns, usage = [], {}, {}
    for sequence, event in enumerate(events, 1):
        index = event.get("step")
        if "reply" in event:
            turns[index] = step(steps, "agent", event["reply"])
        if "command" in event and index in turns:
            # A single reply can issue several commands with the same native step.
            key = f"shell-{sequence}"
            call(turns[index], key, "shell", {"command": event["command"]})
            observe(turns[index], key, str(event.get("output", ""))[:65536])
        if "usage" in event:
            usage = event["usage"]
    return steps, usage.get("input_tokens"), usage.get("output_tokens")


def mini_steps(result):
    steps, calls = [], {}
    for msg in result["messages"]:
        role, text = msg.get("role"), msg.get("content")
        if not isinstance(text, str):
            text = json.dumps(text) if text is not None else ""
        if role == "assistant":
            row = step(steps, "agent", text)
            for tool in msg.get("tool_calls") or []:
                key = tool["id"]
                args = tool["function"]["arguments"]
                if isinstance(args, str):
                    try:
                        args = json.loads(args)
                    except ValueError:
                        pass
                call(row, key, tool["function"]["name"], args if isinstance(args, dict) else {"raw": args})
                calls[key] = row
        elif role == "tool" and msg.get("tool_call_id") in calls:
            key = msg["tool_call_id"]
            observe(calls[key], key, text[:65536])
        elif role in ("system", "user"):
            step(steps, role, text)
    rows = [item.get("usage") or {} for item in result["usage"]]

    def total(field):
        if rows and all(type(row.get(field)) is int for row in rows):
            return sum(row[field] for row in rows)
        return None

    return steps, total("prompt_tokens"), total("completion_tokens")


_TIMING = Path(__file__).resolve().with_name("agent_timing.py")


def _capture(home, runtime):
    if os.environ.get("SOLVER_TIMING") != "0":
        try:
            spec = importlib.util.spec_from_file_location("orbit_agent_timing", _TIMING)
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            return module.capture(home, runtime)
        except Exception:
            pass
    return nullcontext()


def loop(home, scratch, instruction, *, miniswe=False):
    spec = json.loads((home / "harness.json").read_text())
    entry = (home / spec["entrypoint"]).resolve(strict=True)
    if not entry.is_relative_to(home):
        raise ValueError("HarnessGrad entrypoint must stay inside the bundle")
    task = scratch / "task.json"
    task.write_text(json.dumps({"goal": instruction}))
    trace = (scratch if miniswe else Path.cwd()) / "trace.jsonl"
    if trace.exists() or trace.is_symlink():
        raise FileExistsError("Loop expects a fresh trace.jsonl")
    env = dict(os.environ, HG_AGENT_BACKEND="openai", HG_AGENT_API_KEY=os.environ["SOLVER_API_KEY"],
               HG_AGENT_BASE_URL=os.environ["SOLVER_BASE_URL"], HG_AGENT_MODEL=os.environ["SOLVER_MODEL"],
               HG_AGENT_MAX_STEPS=os.environ["SOLVER_TURNS"],
               HG_AGENT_MAX_OUTPUT_TOKENS=os.environ["SOLVER_MAX_TOKENS"])
    if miniswe:
        env["HG_TRACE_PATH"] = str(trace)
    wrapper = [str(_TIMING)] if os.environ.get("SOLVER_TIMING") != "0" and _TIMING.is_file() else []
    subprocess.run([sys.executable, "-B", *(["-I"] if miniswe else []), *wrapper, str(entry), "--task", str(task),
                    "--workdir", str(Path.cwd())], env=env, check=True)
    if trace.is_symlink() or not trace.is_file():
        raise ValueError("HarnessGrad did not return a regular trace")
    with trace.open() as stream:
        events = [json.loads(line) for line in stream if line.strip()]
    reason = None
    if miniswe:
        if not events or events[-1].get("exit_status") not in (
                "Submitted", "LimitsExceeded", "RepeatedFormatError", "TimeExceeded"):
            raise ValueError("Incomplete MiniSWE trace")
        reason = events[-1]["exit_status"]
    steps, prompt, completion = loop_steps(events)
    steps.insert(0, {"step_id": 1, "source": "user", "message": instruction})
    for i, row in enumerate(steps, 1):
        row["step_id"] = i
    return steps, prompt, completion, reason


def mini_result(result):
    reason = result["stop_reason"]
    if reason.startswith("llm_error: Chat Completions generation did not complete: length"):
        reason = "output_token_limit"
    elif reason == "llm_error: model returned no final answer text":
        reason = "no_final_text"
    elif reason != "completed":
        raise RuntimeError("MiniAgent model interaction failed")
    return (*mini_steps(result), reason)


def miniagent(home, scratch, instruction):
    sys.path.insert(0, str(home))
    from runtime import agent
    with _capture(home, agent) as recorder:
        result = asyncio.run(agent.run(
            question=instruction, workspace_dir=str(home), runs_root=str(scratch / "runs"),
            working_dir=str(Path.cwd()), max_turns=int(os.environ["SOLVER_TURNS"]),
            llm_config={"model_name": os.environ["SOLVER_MODEL"], "api_key": os.environ["SOLVER_API_KEY"],
                        "base_url": os.environ["SOLVER_BASE_URL"], "max_tokens": int(os.environ["SOLVER_MAX_TOKENS"]),
                        "llm_max_retries": 3},
        ))
        if recorder is not None:
            recorder.verify_mini(result)
    return mini_result(result)


def partial_steps(framework, instruction, events):
    steps = []
    step(steps, "user", instruction)
    if framework in ("loop", "miniswe"):
        turns, _, _ = loop_steps(events)
        steps.extend(turns)
    else:
        turns = {}
        for event in events:
            turn = event.get("turn")
            if event.get("kind") == "assistant":
                turns[turn] = step(steps, "agent", event.get("content"))
            elif event.get("kind") == "tool_call" and turn in turns:
                row = turns[turn]
                key = f"tool-{turn}-{len(row.get('tool_calls', []))}"
                call(row, key, event["tool"], event["args"])
                observe(row, key, str(event.get("result", ""))[:65536])
    rows = [s for s in steps if s["source"] != "agent" or s["message"].strip() or s.get("tool_calls")]
    for i, row in enumerate(rows, 1):
        row["step_id"] = i
    return rows


def monitor(stop, args, scratch, publish):
    # Harbor can collect the Agent home while the solver is still in a tool call.
    previous = 0
    while not stop.wait(0.5):
        try:
            if args.framework == "miniswe":
                trace = scratch / "trace.jsonl"
            elif args.framework == "loop":
                trace = Path.cwd() / "trace.jsonl"
            else:
                trace, = (scratch / "runs").glob("run_*/trace.jsonl")
                if trace.parent.is_symlink() or not trace.resolve().is_relative_to(scratch):
                    continue
            if trace.is_symlink() or not trace.is_file():
                continue
            size = trace.stat().st_size
            if size == previous or size > 16 * 1024 * 1024:
                continue
            with trace.open("rb") as stream:
                lines = stream.read(size).split(b"\n")[:-1]
            events = [json.loads(line) for line in lines if line.strip()]
            steps = partial_steps(args.framework, args.instruction, events)
            if len(steps) > 1:
                publish(steps, None, None, "partial_trace")
            previous = size
        except (OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError):
            continue


def encode(framework, identity, steps, prompt, completion, stop_reason):
    if not any(s["source"] == "agent" and (s["message"].strip() or s.get("tool_calls")) for s in steps):
        raise RuntimeError("The candidate produced no model response")
    trajectory = {
        "schema_version": "ATIF-v1.7", "trajectory_id": identity,
        "agent": {"name": framework, "version": os.environ["SOLVER_VERSION"],
                  "model_name": os.environ["SOLVER_MODEL"]},
        "steps": steps,
        "final_metrics": {"total_prompt_tokens": prompt, "total_completion_tokens": completion,
                          "total_steps": len(steps)},
    }
    if stop_reason is not None:
        trajectory["final_metrics"]["extra"] = {"stop_reason": stop_reason}
    return json.dumps(trajectory, ensure_ascii=False).replace(os.environ["SOLVER_API_KEY"], "[redacted]")


def publish_trajectory(path, payload, owner):
    out = tempfile.NamedTemporaryFile(dir=path.parent, mode="w", delete=False)
    try:
        with out:
            out.write(payload + "\n")
            out.flush()
            fd = out.fileno()
            os.fchmod(fd, 0o600)
            if owner is not None:
                os.fchown(fd, *owner)
            info = os.fstat(fd)
        os.replace(out.name, path)
        return info.st_ino
    except BaseException:
        Path(out.name).unlink(missing_ok=True)
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("framework", choices=["loop", "miniswe", "miniagent"])
    parser.add_argument("instruction")
    args = parser.parse_args()
    home = Path(os.environ["SOLVER_HOME"]).resolve(strict=True)
    if not os.environ.get("SOLVER_API_KEY") or not os.environ.get("SOLVER_MODEL"):
        raise ValueError("Configure a solver profile before launching the agent")
    path = home / "orbit-trajectory.json"
    if path.exists() or path.is_symlink():
        raise FileExistsError("The solver requires a fresh trajectory")
    if args.framework == "loop" and (Path("trace.jsonl").exists() or Path("trace.jsonl").is_symlink()):
        raise FileExistsError("Loop expects a fresh trace.jsonl")
    identity = str(uuid.uuid4())
    # Capture the mounted Agent home's owner before running candidate code.
    directory = home.stat()
    owner = (directory.st_uid, directory.st_gid) if os.geteuid() == 0 and directory.st_uid != 0 else None
    published = None

    def publish(*values):
        nonlocal published
        payload = encode(args.framework, identity, *values)
        published = publish_trajectory(path, payload, owner)

    with tempfile.TemporaryDirectory(dir=os.environ.pop("SOLVER_SCRATCH", None)) as d:
        execute = miniagent if args.framework == "miniagent" else loop
        stop = threading.Event()
        watcher = threading.Thread(target=monitor, args=(stop, args, Path(d), publish), daemon=True)
        watcher.start()
        try:
            try:
                options = {"miniswe": True} if args.framework == "miniswe" else {}
                values = execute(home, Path(d), args.instruction, **options)
            finally:
                stop.set()
                watcher.join()
            publish(*values)
        except BaseException:
            if published is not None and path.is_file() and path.lstat().st_ino == published:
                path.unlink()
            raise


if __name__ == "__main__":
    main()
