"""Disposable real Docker lifecycle control, always launched by an Orbit Run."""
import json
from pathlib import Path
import subprocess
import time


def run(payload, runtime):
    if payload["action"] == "echo":
        return {"value": payload["value"]}
    stem = "orbit-rsi-" + runtime["run_id"]
    def docker(*args):
        return subprocess.check_output(["docker", *args], text=True).strip()
    network = docker("network", "create", "--internal", stem)
    volume = docker("volume", "create", stem)
    container = docker("run", "-d", "--name", stem, "--network", stem,
                       "--cpus", "1", "--memory", "128m", "-v", stem + ":/scratch",
                       "python:3.12-slim", "python", "-c", "import time; time.sleep(300)")
    child = subprocess.Popen(["sleep", "300"])
    (Path(runtime["directory"]) / "ready.json").write_text(json.dumps({
        "container": container, "network": network, "volume": volume, "pid": child.pid}))
    print("native children ready", flush=True)
    if payload["action"] == "fail":
        raise RuntimeError("intentional native infrastructure control failure")
    time.sleep(300)
    return {}
