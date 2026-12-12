"""Export an already restored native Runtime into the existing Orbit adapter protocol."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys

from adapter import REVISION, catalog, owner_family, owner_name, sha


def bindings(argv, image):
    """Read original namespace declarations without executing its Docker command."""
    binds, env = [], {}
    index = 2
    flags = {"--rm", "--interactive", "--read-only"}
    ignored = {"--name", "--network", "--user", "--cap-drop", "--security-opt",
               "--tmpfs", "--label", "--gpus", "--runtime"}
    while index < argv.index(image):
        flag = argv[index]
        index += 1
        if flag in flags:
            continue
        value = argv[index]
        index += 1
        if flag in ignored:
            continue
        if flag == "--env":
            key, value = value.split("=", 1)
            env[key] = value
        elif flag == "--mount":
            parts = value.split(",")
            row = dict(p.split("=", 1) for p in parts if "=" in p)
            if row.get("type") != "bind" or set(row) != {"type", "src", "dst"}:
                raise ValueError("Only original explicit bind mounts are accepted")
            if "docker.sock" in row["src"] or "docker.sock" in row["dst"]:
                raise ValueError("The native service never receives a Docker socket")
            binds.append({"source": row["src"], "target": row["dst"],
                          "mode": "ro" if "readonly" in parts else "rw"})
        else:
            raise ValueError("Unknown native namespace option: " + flag)
    return binds, env


def dedicated(row, selected, family, native_image, locks, inputs):
    """Use only the original operator and an explicit reviewed read-only namespace."""
    if not inputs:
        raise ValueError("Dedicated saved states require --owner-inputs")
    task = row["task_id"]
    operator, launch = Path(row["owner_config"]), Path(row["launch"])
    files = {str(selected): sha(selected), str(operator): row["owner_config_sha256"],
             str(launch): row["launch_sha256"]}
    config = json.loads(operator.read_text())
    lifecycle = {"exclusive_gpu": True, "no_automatic_retry": True, "owned_cleanup_required": True,
                 "validation_watchdog_s": 600}
    lifecycle.update({"read_only_inputs": True} if family == "cloth"
                     else {"read_only_namespace": True, "persistent_dispatch_identity": True})
    if (type(config["gpu"]) is not int or config["gpu"] != 0 or
            config["outer_lifecycle"] != lifecycle or
            json.loads(launch.read_text())["task_name"] != task):
        raise ValueError("Expected the selected original operator lifecycle with exclusive visible GPU zero")
    workspace = config["workspace"]
    python = ["/usr/local/bin/python3.11", "-B", "-u", "-m"]
    if family == "cloth":
        if config["schema"] != "robotagentbench.cloth_operator.v1":
            raise ValueError("Expected the original cloth operator")
        output = workspace["output_root"]
        command = [*python, "robotagentbench.simulation.cloth.launcher", str(operator),
                   "--task", task, "--execute", str(launch), "--output", "{output}"]
    else:
        dispatch = Path(row["dispatch"])
        files[str(dispatch)] = sha(dispatch)
        descriptor = json.loads(dispatch.read_text())
        if (config["schema"] != "robotagentbench.specialized_operator.v1"
                or descriptor["family"] != family or descriptor["task_name"] != task
                or descriptor["operator_sha256"] != files[str(operator)]
                or descriptor["launch_sha256"] != files[str(launch)] or descriptor["launch"] != str(launch)):
            raise ValueError("Dedicated dispatch differs from the selected task")
        output = config["families"][family]["tasks"][task]["output_parent"]
        command = [*python, "robotagentbench.simulation.specialized.operator", str(operator),
                   "--family", family, "--task", task, "--execute", "--launch", str(launch),
                   "--dispatch", str(dispatch), "--output", "{output}"]
    binds = []
    for item in json.loads(inputs.read_text()):
        src, target = Path(item["source"]), Path(item["target"])
        if (set(item) != {"source", "target"} or src.resolve(strict=True) != src
                or len(src.parts) < 3 or src.parts[1] in ("proc", "sys", "dev", "run")
                or Path.home().is_relative_to(src) or not (src.is_file() or src.is_dir())
                or "docker.sock" in str(src) or "docker.sock" in str(target)):
            raise ValueError("Dedicated inputs must be explicit canonical read-only files or directories")
        binds.append({"source": str(src), "target": str(target), "mode": "ro"})
    lock_target = workspace["lock_root"]
    targets = [Path(b["target"]) for b in binds] + [Path(output), Path(lock_target)]
    if (not locks.is_dir() or len(locks.parts) < 3 or locks.parts[1] in ("proc", "sys", "dev")
            or Path.home().is_relative_to(locks) or len(set(targets)) != len(targets)
            or any(locks.is_relative_to(b["source"]) or Path(b["source"]).is_relative_to(locks) for b in binds)
            or any(not p.is_absolute() or ".." in p.parts or len(p.parts) < 2
                   or p.parts[1] in ("adapter", "evidence", "dev", "proc", "sys") for p in targets)
            or any(p != w and (p.is_relative_to(w) or w.is_relative_to(p))
                   for w in targets[-2:] for p in targets)):
        raise ValueError("Dedicated writable output and lock mounts must be isolated")
    for path, digest in files.items():
        p = Path(path)
        if p.resolve(strict=True) != p or sha(p) != digest:
            raise ValueError("Changed dedicated owner input")
        if p == selected:
            continue
        covering = [b for b in binds if p.is_relative_to(b["target"])]
        if not covering:
            raise ValueError(f"Missing reviewed namespace binding for {p}")
        mount = max(covering, key=lambda b: len(Path(b["target"]).parts))
        if Path(mount["source"]) / p.relative_to(mount["target"]) != p:
            raise ValueError("Dedicated operator, launch and dispatch must retain canonical paths")
    binds.append({"source": str(locks), "target": lock_target, "mode": "rw"})
    accepted = os.environ.get("OMNI_KIT_ACCEPT_EULA", "")
    if accepted.upper() not in ("YES", "Y", "1"):
        raise ValueError("Accept the NVIDIA Omniverse EULA before native execution")
    return {"family": family, "image": native_image, "nativeTask": task, "actualSeed": row["actual_seed"],
            "files": files, "binds": binds, "command": command, "outputPrefix": output,
            "env": {"OMNI_KIT_ACCEPT_EULA": accepted, "NVIDIA_DRIVER_CAPABILITIES": "compute,utility,graphics",
                    "HOME": "/tmp/rab-home"}}


def export(source, selected, native_image, name, locks, owner_inputs=None):
    from robotagentbench import namespace
    from robotagentbench.model_examples import docker_workflow as workflow
    from robotagentbench.model_examples.relocation import aliases
    row = json.loads(selected.read_text())
    if row["schema"] != "robotagentbench.restored_compact_initial_state.v1":
        raise ValueError("Expected a saved configuration restoration")
    task, ordinal = row["task_id"], row["episode"]
    groups = catalog(source)
    matches = [group for group in groups if group.split("/")[1] == task]
    if len(matches) != 1 or ordinal not in groups[matches[0]]:
        raise ValueError("The restored receipt is not a released saved configuration")
    group = matches[0]
    release = json.loads((source / "resources/saved-instances-0.2.17.json").read_text())
    member = f"instances/{group}/{ordinal:02d}.json"
    hashes = [archive["members"][member]["sha256"] for archive in release["archives"].values()
              if member in archive["members"]]
    if hashes != [row.get("state_sha256")]:
        raise ValueError("Restored configuration differs from the released saved state")
    if row.get("resampled") is not False or row.get("physics_scoring_modified") is not False:
        raise ValueError("Use the unchanged native saved-configuration restoration")
    family = owner_family(group)
    if family != "room":
        return group, str(ordinal), dedicated(row, selected, family, native_image, locks, owner_inputs)
    if not name or owner_inputs:
        raise ValueError("The room owner requires --deployment")
    selected, row, base, native_source, _ = workflow.selection(selected)
    argv = namespace.command(base, native_image, "run", name=name, gpu=0, locks=locks,
                             native_deployment=True)
    binds, env = bindings(argv, native_image)
    binds.append({"source": str(base), "target": str(base), "mode": "rw"})
    binds.append({"source": str(selected.parent), "target": str(selected.parent), "mode": "ro"})
    for alias in aliases(base, task, row.get("readonly_resource_aliases", [])):
        binds.append({**alias, "mode": "ro"})
    targets = [b["target"] for b in binds]
    if len(set(targets)) != len(targets):
        raise ValueError("Conflicting native mount aliases")
    launch = Path(row["launch"])
    declaration = json.loads(launch.read_text())
    if declaration.get("task_name") != owner_name(group):
        raise ValueError("Restored launch does not select the expected native owner")
    command = ["/usr/local/bin/python3.11", "-B", "-u", "-m",
               "robotagentbench.model_examples.native_worker", "--runtime", str(base),
               "--sdk-site", "/opt/robotagentbench/native", "--launch", str(launch),
               "--output", "{output}", "--lock-root", "/locks", "--gpu", "0",
               "--input-root", str(native_source), "--execute"]
    if row.get("public_input_binding"):
        command += ["--public-input-binding", row["public_input_binding"]]
    # Validate every copied Runtime byte again before admission. Keys and model state
    # do not belong in this benchmark Runtime.
    files = {}
    for path in sorted(base.rglob("*")):
        if path.is_symlink():
            raise ValueError("Prepared Runtime must use canonical files, not symlinks")
        if path.is_file():
            files[str(path)] = sha(path)
    files[str(selected)] = sha(selected)
    return group, str(ordinal), {
        "runtime": str(base), "image": native_image, "nativeTask": owner_name(group), "actualSeed": row["actual_seed"],
        "files": files, "binds": binds, "env": env, "command": command,
        "deployment": {"name": name, "image": native_image},
        "outputPrefix": str(workflow.output_root(native_source, declaration))}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--selection", type=Path, required=True)
    parser.add_argument("--native-image", required=True)
    parser.add_argument("--agent-image", required=True)
    route = parser.add_mutually_exclusive_group(required=True)
    route.add_argument("--deployment")
    route.add_argument("--owner-inputs", type=Path, help="Reviewed read-only bindings for a dedicated owner")
    parser.add_argument("--lock-root", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    args = parser.parse_args()
    source = args.source.resolve(strict=True)
    if subprocess.check_output(["git", "-C", str(source), "rev-parse", "HEAD"], text=True).strip() != REVISION:
        raise ValueError("Use the pinned RobotAgentBench source")
    subprocess.run(["git", "-C", str(source), "diff", "--quiet", "HEAD", "--"], check=True)
    sys.path.insert(0, str(source / "src"))
    from robotagentbench.simulation.native_deployment import image_id
    def image(value):
        return image_id(subprocess.check_output(
            ["docker", "image", "inspect", "--format", "{{.Id}}", value], text=True).strip())
    native_image, agent_image = image(args.native_image), image(args.agent_image)
    label = subprocess.check_output(["docker", "image", "inspect", "--format",
        '{{index .Config.Labels "org.orbit.robotagentbench.source"}}', native_image], text=True).strip()
    if label != REVISION:
        raise ValueError("Wrap the pinned native image before preparing its deployment")
    group, ordinal, entry = export(source, args.selection.resolve(strict=True), native_image,
                                   args.deployment, args.lock_root.resolve(strict=True), args.owner_inputs)
    output = args.output_dir.resolve()
    output.mkdir(parents=True, exist_ok=True)
    manifest = output / "prepared.json"
    value = json.loads(manifest.read_text()) if manifest.exists() else {
        "version": 1, "revision": REVISION, "episodes": {},
        "sourceFiles": {p.relative_to(source / "src/robotagentbench").as_posix(): sha(p)
                        for p in sorted((source / "src/robotagentbench").rglob("*.py"))}}
    if value.get("revision") != REVISION:
        raise ValueError("Do not combine source revisions in a prepared manifest")
    if ordinal in value["episodes"].get(group, {}):
        raise ValueError("Do not overwrite an existing frozen saved configuration")
    value["episodes"].setdefault(group, {})[ordinal] = entry
    manifest.write_text(json.dumps(value, indent=2) + "\n")
    config = {"name": "robotagentbench-raw22", "path": str(source),
              "adapter": str(Path(__file__).parent / "adapter.py"),
              "resources": str(Path(__file__).parent / "resources.json"),
              "config": {"prepared": str(manifest), "image": agent_image}}
    (output / "benchmark.json").write_text(json.dumps(config, indent=2) + "\n")
    print("Prepared native saved configuration; no simulator or model was started.")


if __name__ == "__main__":
    main()
