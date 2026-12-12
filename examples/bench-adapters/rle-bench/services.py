"""Plan pinned RLE runtime profiles without editing upstream task directories."""
import hashlib
import json
from pathlib import Path
import re
import shutil

import transfer

METERED = {"task01": "develop", "task02": transfer.STEPS[-1], "task03": "attempt"}
SERVICE = {*METERED, "task06"}
ADAPTED = {*SERVICE, "task04"}
ASSET_MOUNT = "/opt/src/robocasa/robocasa/models/assets"
# Entire suffix starting after [environment.healthcheck]. Only these exact lifecycle
# declarations are implemented below, including task01's sole named step.
LIFECYCLE = {
    "task01": "6545782348180dbf8b05f135ff7c2cb1432fdeecb686e44db202d698714701bc",
    "task02": "de780072a198e8fa155c5375604eb721645780c0b3601e90afe4abc6dbf1976a",
    "task03": "ae04566e513558e4344d96c0d16443ad1c75290cd5bd0211fb1daf2f3e9ec63b",
    "task06": "6ee7e9217c19cb7cdbe2a5d468e3d27435a4ff92e1600ef399d16d434ed7e1bd",
}


def planning_tree(root, dest, mapping):
    for task in mapping:
        family = task.split("/")[0]
        src = root / "tasks" / task
        out = dest / "tasks" / task
        out.parent.mkdir(parents=True, exist_ok=True)
        if family not in ADAPTED:
            out.symlink_to(src, target_is_directory=True)
            continue
        env = out / "environment"
        env.mkdir(parents=True)
        data = (src / "task.toml").read_text()
        if family in SERVICE:
            data, _, lifecycle = data.partition("[environment.healthcheck]")
            if hashlib.sha256(lifecycle.encode()).hexdigest() != LIFECYCLE[family]:
                raise ValueError(f"Unsupported lifecycle for {task}")
        if family in METERED:
            # Harbor plans the Agent role. Root control and grading run only on the private service.
            data = data.replace('multi_step_reward_strategy = "final"\n', '')
            data = data.replace('network_mode = "allowlist"\nallowed_hosts = []', 'network_mode = "no-network"')
            image = re.search(r'^docker_image = ".+"$', data, re.MULTILINE)[0]
            data += '\n[verifier]\nenvironment_mode = "separate"\nnetwork_mode = "no-network"\n[verifier.environment]\n' + image + '\ngpus = 0\n'
        else:
            # The separate verifier is CPU-only. Harbor otherwise inherits the solve GPU count.
            data = data.replace('[verifier.environment]\n', '[verifier.environment]\ngpus = 0\n')
        (out / "task.toml").write_text(data)
        phase = src / "steps/develop" if family in ("task01", "task02") else src
        shutil.copyfile(phase / "instruction.md", out / "instruction.md")
        if (phase / "solution").is_dir():
            shutil.copytree(phase / "solution", out / "solution")
        (out / "tests").symlink_to(src / "tests", target_is_directory=True)
        compose = src / "environment/docker-compose.yaml"
        if compose.exists():
            text = compose.read_text()
            if family != "task06":
                # Upstream passes the chosen GPU through this one variable. Orbit uses its lease.
                text = text.replace("device_ids: ['${RLEBENCH_GPU:-0}']", "count: 1")
            if family in ("task01", "task02"):
                mount = "    volumes:\n      - ${ROBOCASA_ASSET_DIR:?set ROBOCASA_ASSET_DIR}:" + ASSET_MOUNT + ":ro\n"
                if not text.endswith(mount):
                    raise ValueError("Unsupported RoboCasa asset binding")
                text = text[:-len(mount)]
            (env / compose.name).write_text(text)
        elif family == "task06":
            (env / "Dockerfile").symlink_to(src / "environment/Dockerfile")
        else:
            raise ValueError(f"Missing upstream GPU binding for {task}")


def source_assets(req):
    benchmark = req["benchmark"]
    root = Path(benchmark["path"])
    return Path(benchmark["config"].get(
        "robocasaAssets", root / "third_party/robocasa/robocasa/models/assets")).resolve()


def private_service(req, spec):
    task = req["trial"]["task"]
    family = task.split("/")[0]
    if family not in SERVICE:
        return
    if spec.get("commandUser") != "agent" or not spec.get("root") or req["trial"].get("hostNetwork"):
        raise ValueError("RLE simulator tasks require the isolated agent user and non-host networking")
    metered = family in METERED
    sock = {"volume": "sockets", "target": "/run/rlebench"}
    resources = spec["resources"]
    sim_cpu, sim_mem = (6, 20) if metered else (2, 3)
    resources["cpus"] -= sim_cpu
    resources["memGB"] -= sim_mem
    service = {
        "name": "simulator", "image": spec["image"], "env": dict(spec["env"]),
        "cpus": sim_cpu, "memGB": sim_mem, "volumes": [sock], "networks": [], "noNetwork": True,
        "healthcheck": {"command": ["/opt/healthcheck.sh"] if metered else ["test", "-f", "/run/rlebench/task06-ready"],
                        "intervalSec": 2, "timeoutSec": 5, "startPeriodSec": 300 if metered else 5,
                        "retries": 10 if metered else 60},
    }
    spec.update(entrypoint="/usr/bin/env", volumes=["sockets"], volumeMounts=[{**sock, "mode": "ro"}],
                services=[service], dependsOn=["simulator"])
    # Run the stock image, but hide its private package even from the Agent-side
    # supervisor. The simulator is the sole owner of task answers and control state.
    hidden = Path(req["trial"]["staging"]) / "private-mask"
    hidden.mkdir(parents=True, exist_ok=True)
    if any(hidden.iterdir()):
        raise ValueError("Private package mask must be empty")
    spec.setdefault("mounts", []).append({"source": str(hidden), "target": "/opt/private", "mode": "ro"})
    if not metered:
        service["collect"] = ["/logs/renderer"]
        # The original service closes malformed requests without changing simulator state.
        # A live connection proves the startup marker did not outlive the renderer.
        spec["hooks"] = [{"service": "simulator", "timeoutSec": 15, "command":
            "python -I -c 'import socket; s=socket.socket(socket.AF_UNIX); s.settimeout(10); "
            "s.connect(\"/run/rlebench/task06-training.sock\"); s.close()' && "
            "mkdir -p /logs/renderer && touch /logs/renderer/live"}]
        return
    if family in ("task01", "task02"):
        assets = source_assets(req)
        if not (assets / "ROBOCASA_ASSET_VERSION").is_file():
            raise ValueError("Task needs the official RoboCasa assets, including ROBOCASA_ASSET_VERSION")
        service["binds"] = [{"source": str(assets), "target": ASSET_MOUNT, "mode": "ro"}]
    step = METERED[family]
    service.update(gpusOf="main", collect=["/logs/verifier"])
    script = Path(req["trial"]["staging"]) / "metered.py"
    script.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(Path(__file__).with_name("metered.py"), script)
    service.setdefault("binds", []).append({"source": str(script), "target": "/metered.py", "mode": "ro"})
    if family == "task03":
        # The broker socket briefly precedes scene readiness, especially on an empty run.
        service["healthcheck"]["command"] = ["/bin/sh", "-ec",
            "/opt/healthcheck.sh && python -I /metered.py ready attempt"]
    if family == "task02":
        transfer_plan(req, spec, service)
        return
    spec["hooks"] = [
        {"service": "simulator", "command": f"/opt/control.sh {step}", "timeoutSec": 180},
        {"service": "simulator", "command": f"mkdir -p /logs/verifier && chown agent /logs/verifier && "
         f"/opt/verify.sh {step} && python -I /metered.py export {step}", "timeoutSec": 300},
    ]


def transfer_plan(req, spec, service):
    trial = req["trial"]
    root = Path(req["benchmark"]["path"]) / "tasks" / trial["task"] / "steps"
    staging = Path(trial["staging"])
    method = trial["method"]["agent"]
    if method not in ("empty", "oracle", *transfer.HOMES):
        raise ValueError("Task02 supports only Codex and Claude Code for isolated repeated Agent sessions")
    if {p.name for p in root.iterdir() if p.is_dir()} != set(transfer.STEPS):
        raise ValueError("Unexpected transfer stages")
    instructions = {step: (root / step / ("solution/solve.sh" if method == "oracle" else "instruction.md")).read_text()
                    for step in transfer.STEPS}
    (staging / "instructions.json").write_text(json.dumps(instructions))
    script = staging / "transfer.py"
    shutil.copyfile(Path(__file__).with_name(script.name), script)
    mount = {"source": str(script), "target": "/transfer.py", "mode": "ro"}
    service["binds"].extend([mount, {"source": str(staging / "instructions.json"),
                                    "target": "/instructions.json", "mode": "ro"}])
    service.update(entrypoint="/usr/bin/tini", command=["-g", "--", "/usr/local/bin/python", "-I",
                                                       "/transfer.py", "simulator"])
    workspace = {"volume": "workspace", "target": "/workspace"}
    service["volumes"].append(workspace)
    spec["volumes"].append("workspace")
    spec["volumeMounts"].append(workspace)
    handoff = Path(req["benchmark"]["path"]) / "rlebench/runtime/handoff.py"
    shutil.copyfile(handoff, staging / "handoff.py")
    spec["mounts"] = [*[m for m in spec["mounts"] if m["target"] == "/opt/private"], mount,
                      {"source": str(staging / "handoff.py"), "target": "/opt/transfer/handoff.py", "mode": "ro"}]
    # This supervisor alone starts as root. Each CLI subprocess drops uid, gid and
    # supplementary groups before exec; the simulator alone can change private grades.
    del spec["commandUser"]
    wrapper = ["/usr/local/bin/python", "-I", "/transfer.py", method]
    if method in transfer.HOMES:
        spec["agentTask"] = {"wrapper": wrapper, "instruction": transfer.PROMPT}
    else:
        spec["command"] = wrapper
    # The trial's default covers six independent Agent budgets plus each native hook.
    spec["timeoutMin"] = trial.get("timeoutMin") or (sum(transfer.BUDGET.values()) // 60 + 6 * 8 + 5)


def metered_verify(req):
    family = req["trial"]["task"].split("/")[0]
    step = METERED[family]
    solve = req["solve"]
    service = next(s for s in solve["run"]["spec"]["services"] if s["name"] == "simulator")
    env = service["env"]
    source = Path(req["benchmark"]["path"]) / "tasks" / req["trial"]["task"] / "task.toml"
    settings = source.read_text()
    for key in ("RLEBENCH_TASK", "RLEBENCH_LEVEL", *(["RLEBENCH_GROUP"] if family == "task02" else [])):
        expected = re.search(rf'^{key} = "([^"]*)"$', settings, re.MULTILINE)
        if expected is None or env.get(key) != expected[1]:
            raise ValueError("Incorrect simulator task binding")
    evidence = Path(solve["output"]) / "services/simulator/logs/verifier"
    script = Path(req["trial"]["staging"]) / "metered.py"
    script.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(Path(__file__).with_name("metered.py"), script)
    return {"spec": {
        "image": service["image"], "entrypoint": "/usr/bin/env", "root": True,
        "command": ["python", "-I", "/metered.py", "verify", step],
        "env": env, "network": False, "timeoutMin": 5, "resources": {"cpus": 2, "memGB": 4, "gpus": 0},
        "mounts": [{"source": str(evidence), "target": "/evidence", "mode": "ro"},
                   {"source": str(script), "target": "/metered.py", "mode": "ro"}],
        "collect": ["/logs/verifier"],
    }}
