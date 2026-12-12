"""Export the private native ledger after handoff and independently regrade it on CPU."""
import json
from pathlib import Path
import sys


def check(state, diagnosis, config, step):
    steps = ["develop", *(f"eval_{i:02}" for i in range(1, 6))] if config["mode"] == "task02" else [step]
    if state["config"] != config or state["phase"] != "finished" or state["finished_steps"] != steps:
        raise ValueError("RLE simulator did not finalize the expected task and step")
    if not diagnosis["ledger_ok"] or not diagnosis["handoff_ok"] or diagnosis.get("error"):
        raise ValueError("RLE ledger or handoff failed")
    if state["failures"] or diagnosis["infrastructure_failures"]:
        raise ValueError("RLE simulator recorded an infrastructure failure")


def main(mode, step):
    sys.path.insert(0, "/opt/private")
    from harness.task import configuration
    from rlebench.runtime.scoring import score
    from rlebench.runtime.store import read_state

    if mode == "ready":
        current = read_state("/var/lib/rlebench/ledger.sqlite")
        if not current["ready"] or current["failures"]:
            raise RuntimeError("Simulator scene is unavailable")
        return
    dest = Path("/logs/verifier")
    dest.mkdir(parents=True, exist_ok=True)
    src = dest if mode == "export" else Path("/evidence")
    state = (read_state("/var/lib/rlebench/ledger.sqlite") if mode == "export"
             else json.loads((src / "state.json").read_text()))
    diagnosis = json.loads((src / "diagnosis.json").read_text())
    config = configuration()
    check(state, diagnosis, config, step)
    metrics = None
    if step == "attempt":
        from harness.metrics import metrics
    reward = score(state, metrics=metrics)
    if reward != json.loads((src / "reward.json").read_text()):
        raise ValueError("Native RLE reward disagrees with the independent ledger score")
    if mode == "export":
        (dest / "state.json").write_text(json.dumps(state, allow_nan=False))
    else:
        (dest / "diagnosis.json").write_text(json.dumps(diagnosis))
        (dest / "reward.json").write_text(json.dumps(reward, allow_nan=False))


if __name__ == "__main__":
    main(*sys.argv[1:])
