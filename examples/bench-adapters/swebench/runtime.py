"""Run the original eval script and resolved decision without the upstream Docker launcher."""

import hashlib
import json
import os
import re
from pathlib import Path
import subprocess
import sys
import tempfile

REPOSITORY = Path("/testbed")


def evaluation_spec(row):
    from swebench.harness.constants import MAP_REPO_TO_EXT, MAP_REPO_VERSION_TO_SPECS
    from swebench.harness.test_spec.create_scripts import make_eval_script_list
    from swebench.harness.test_spec.test_spec import TestSpec

    spec = MAP_REPO_VERSION_TO_SPECS[row["repo"]][row["version"]]
    criteria = {key: json.loads(row[key]) if isinstance(row[key], str) else row[key]
                for key in ("FAIL_TO_PASS", "PASS_TO_PASS")}
    # make_test_spec also fetches image-build requirements; prepared images need only its evaluation fields.
    return TestSpec(instance_id=row["instance_id"], repo=row["repo"], version=row["version"],
        repo_script_list=[], env_script_list=[],
        eval_script_list=make_eval_script_list(row, spec, "testbed", "/testbed", row["base_commit"], row["test_patch"]),
        arch="x86_64", language=MAP_REPO_TO_EXT[row["repo"]],
        docker_specs=spec.get("docker_specs", {}), namespace="swebench", **criteria)


def verify(src, solve, out):
    from swebench.harness.constants import START_TEST_OUTPUT, END_TEST_OUTPUT
    from swebench.harness.grading import get_eval_report
    from swebench.harness.run_evaluation import GIT_APPLY_CMDS

    row = json.loads((src / "instance.json").read_text())
    test_spec = evaluation_spec(row)
    patch_file = solve / "model.patch"
    patch = patch_file.read_text() if patch_file.is_file() else ""
    result = {"task": row["instance_id"], "resolved": False, "harnessVersion": "3.0.15",
              "baseCommit": row["base_commit"]}
    if not patch.strip():
        result["reason"] = "empty_patch"
        return result
    subprocess.run(["git", "config", "--global", "--add", "safe.directory", "/testbed"], check=True)
    head = subprocess.run(["git", "rev-parse", "HEAD"], cwd="/testbed", check=True,
                          text=True, capture_output=True).stdout.strip()
    result["repositoryHead"] = head
    applied = False
    with (out / "patch_output.txt").open("w") as log:
        for command in GIT_APPLY_CMDS:
            import shlex
            attempt = subprocess.run([*shlex.split(command), str(patch_file)], cwd="/testbed", stdout=log, stderr=subprocess.STDOUT)
            if attempt.returncode == 0:
                applied = True
                break
    if not applied:
        result["reason"] = "inapplicable_patch"
        return result
    with tempfile.TemporaryDirectory(prefix="swebench-verify-") as temporary:
        script = Path(temporary) / "eval.sh"
        script.write_text(test_spec.eval_script)
        with (out / "test_output.txt").open("w") as log:
            test_env = {k: v for k, v in os.environ.items() if k != "PYTHONPATH"}
            process = subprocess.run(["bash", str(script)], cwd="/testbed", env=test_env, stdout=log, stderr=subprocess.STDOUT)
    log_text = (out / "test_output.txt").read_text()
    if START_TEST_OUTPUT not in log_text or END_TEST_OUTPUT not in log_text:
        raise RuntimeError("Official evaluation did not produce complete test output; inspect test_output.txt")
    setup_text = log_text.split(START_TEST_OUTPUT)[0]
    if re.search(r"(?m)^error: subprocess-exited-with-error$|^ERROR: (Could not find a version|No matching distribution|Could not install packages|Failed building wheel)", setup_text):
        raise RuntimeError("Original evaluation setup failed; inspect test_output.txt")
    report = get_eval_report(test_spec, {"instance_id": row["instance_id"], "model_patch": patch,
        "model_name_or_path": "orbit"}, str(out / "test_output.txt"), include_tests_status=True)
    result.update(report[row["instance_id"]])
    result["evalExitCode"] = process.returncode
    return result


def check_certificate(src, target=Path("/testbed/requests/cacert.pem")):
    item = json.loads((src / "task.json").read_text())
    expected = item["source"].get("caBundleSha256")
    if expected is None:
        return False
    if hashlib.sha256(target.read_bytes()).hexdigest() != expected:
        raise RuntimeError("Mounted CA bundle differs from the frozen benchmark input")
    return True


def prepare_candidate(src):
    item = json.loads((src / "task.json").read_text())
    ca = check_certificate(src)
    subprocess.run(["git", "config", "--global", "--add", "safe.directory", str(REPOSITORY)], check=True)
    if ca:
        subprocess.run(["git", "reset", "--mixed", item["base_commit"]], cwd=REPOSITORY, check=True)
        subprocess.run(["git", "restore", "--source", item["base_commit"], "--worktree", "--", ".",
                        ":(exclude)requests/cacert.pem"], cwd=REPOSITORY, check=True)
        subprocess.run(["git", "update-index", "--assume-unchanged", "requests/cacert.pem"], cwd=REPOSITORY, check=True)
    else:
        subprocess.run(["git", "reset", "--hard", item["base_commit"]], cwd=REPOSITORY, check=True)


def export_workspace_patch(src, out):
    patch = out / "model.patch"
    if patch.exists() or patch.is_symlink():
        return
    item = json.loads((src / "task.json").read_text())
    result = subprocess.run(["git", "diff", "--binary", item["base_commit"], "--"],
                            cwd=REPOSITORY, capture_output=True, check=True)
    patch.write_bytes(result.stdout)


def run_candidate(src, out, command):
    prepare_candidate(src)
    result = subprocess.run(command, check=False)
    export_workspace_patch(src, out)
    return result.returncode


def run(mode, src=Path("/input"), solve=Path("/solve"), out=None):
    out = out or Path(os.environ["ORBIT_OUTPUT"])
    out.mkdir(parents=True, exist_ok=True)
    if mode == "candidate":
        if sys.argv[2:3] == ["--export-workspace-patch"]:
            return run_candidate(src, out, sys.argv[3:])
        prepare_candidate(src)
        os.execvp(sys.argv[2], sys.argv[2:])
    if mode in ("oracle", "empty"):
        prepare_candidate(src)
        item = json.loads((src / "task.json").read_text())
        (out / "model.patch").write_text(item["patch"] if mode == "oracle" else "")
        return
    item = json.loads((src / "task.json").read_text())
    try:
        check_certificate(src)
        result = verify(src, solve, out)
    except Exception as exc:
        result = {"task": item["task"], "error": f"{type(exc).__name__}: {exc}"}
    result["source"] = item["source"]
    (out / "result.json").write_text(json.dumps(result, indent=2) + "\n")


if __name__ == "__main__":
    sys.exit(run(sys.argv[1]))
