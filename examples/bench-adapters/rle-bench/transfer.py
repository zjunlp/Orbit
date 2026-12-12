"""Task02. Only the two trusted supervisors exchange phase commands.

The simulator owns all instructions, transitions, model-independent grading and file
handoff. The main container runs an unprivileged CLI with a fresh home on each turn.
"""
import json
import os
from pathlib import Path
import pwd
import shutil
import socket
import struct
import subprocess
import sys
import time

SOCKET = "/run/rlebench/orbit-steps.sock"
STEPS = ("develop", "eval_01", "eval_02", "eval_03", "eval_04", "eval_05")
BUDGET = {name: 28800 if name == "develop" else 3600 for name in STEPS}
PROMPT = "ORBIT_RLE_STEP_INSTRUCTION"
HOMES = {"codex": ("CODEX_HOME", "codex", "sessions"), "claude-code": ("CLAUDE_CONFIG_DIR", "claude", "projects")}


def wait_for_scene(deadline):
    # The broker treats finishing an uninitialized scene as a simulator crash.
    # Even an empty control can exit before async loading completes. Wait only
    # after the CLI has stopped and only within the remaining step budget.
    from rlebench.runtime.store import read_state
    while True:
        state = read_state("/var/lib/rlebench/ledger.sqlite")
        if state["failures"]:
            raise RuntimeError("Native transfer simulator failed")
        if state["ready"]:
            return
        if time.monotonic() >= deadline:
            raise TimeoutError("Native transfer scene never became ready")
        time.sleep(0.5)


def phases(peer, instructions):
    """Trusted side. Native control closes each step before the next one opens."""
    verifier = Path("/logs/verifier")
    with peer.makefile("rb") as stream:
        for step in STEPS:
            deadline = time.monotonic() + BUDGET[step]
            peer.sendall(json.dumps([step, instructions[step]]).encode() + b"\n")
            if stream.readline(32) != (step + "\n").encode():
                raise RuntimeError("Lost or out-of-order transfer step")
            wait_for_scene(deadline)
            env = {**os.environ, "RLEBENCH_STEP": step}
            subprocess.run(["/opt/control.sh", step], env=env, check=True, timeout=180)
            verifier.mkdir(parents=True, exist_ok=True)
            shutil.chown(verifier, user="agent")
            subprocess.run(["/opt/verify.sh", step], env=env, check=True, timeout=300)
            diagnosis = json.loads((verifier / "diagnosis.json").read_text())
            if (not diagnosis.get("ledger_ok") or not diagnosis.get("handoff_ok")
                    or diagnosis.get("infrastructure_failures") or diagnosis.get("error")):
                raise RuntimeError(f"Native transfer failed during {step}")
            if step != STEPS[-1]:
                verifier.rename(verifier.with_name(f"verifier-{step}"))
        subprocess.run([sys.executable, "-I", "/metered.py", "export", STEPS[-1]], check=True)
        peer.sendall(b"finished\n")


def simulator():
    sys.path.insert(0, "/opt/private")
    instructions = json.loads(Path("/instructions.json").read_text())
    with socket.socket(socket.AF_UNIX) as listener:
        listener.bind(SOCKET)
        os.chmod(SOCKET, 0o600)
        listener.listen(1)
        child = subprocess.Popen(["/opt/entrypoint.sh"])
        try:
            with listener.accept()[0] as peer:
                _, uid, _ = struct.unpack("3i", peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
                if uid != 0:
                    raise PermissionError("Root supervisor required")
                phases(peer, instructions)
            # Orbit collects the private ledger when the main process exits.
            child.wait()
        finally:
            child.terminate()


def argv_for(method, command, instruction):
    if method == "empty":
        return ["/usr/bin/true"]
    if method == "oracle":
        return ["/bin/sh", "-c", instruction]
    if method not in HOMES or command.count(PROMPT) != 1:
        raise ValueError("Task02 requires a fresh built-in Codex or Claude CLI command")
    return [instruction if word == PROMPT else word for word in command]


def launch(method, command, account, step, instruction):
    from handoff import copy_regular, stop_agents
    home = Path(account.pw_dir)
    if home != Path("/home/agent") or not account.pw_uid:
        raise PermissionError("Task02 requires the native unprivileged agent account")
    shutil.rmtree(home)
    home.mkdir(mode=0o700)
    (home / "tmp").mkdir(mode=0o700)
    env = {**os.environ, "TMPDIR": str(home / "tmp"), "HOME": str(home), "USER": "agent", "LOGNAME": "agent"}
    if method in HOMES:
        variable, name, records = HOMES[method]
        # Keep the host-mounted template and previous transcripts root-only. Initialize
        # sessions from frozen credentials/config, never from earlier conversations.
        source = Path("/orbit/agent") / name
        copy_regular(source, home / name)
        env[variable] = str(home / name)
    for item in [home, *home.rglob("*")]:
        os.chown(item, account.pw_uid, account.pw_gid, follow_symlinks=False)
    try:
        result = subprocess.run(argv_for(method, command, instruction), cwd="/workspace", env=env,
                                user=account.pw_uid, group=account.pw_gid, extra_groups=[],
                                timeout=BUDGET[step], start_new_session=True, umask=0o007,
                                stdin=subprocess.DEVNULL, close_fds=True)
        result.check_returncode()
    except subprocess.TimeoutExpired:
        print(f"Native Agent budget exhausted during {step}", flush=True)
    finally:
        stop_agents(account.pw_uid)
        # A surviving detached worker could race the next workspace restore.
        for status in Path("/proc").glob("[0-9]*/status"):
            try:
                fields = dict(line.split(":", 1) for line in status.read_text().splitlines())
            except (FileNotFoundError, ProcessLookupError):
                continue
            if int(fields["Uid"].split()[0]) == account.pw_uid and not fields["State"].strip().startswith("Z"):
                raise RuntimeError("Agent processes survived native step cleanup")
    if method in HOMES and not (home / name).is_symlink() and (home / name / records).is_dir():
        copy_regular(home / name / records, Path("/orbit/agent/transfer") / step)


def run(method, command):
    sys.path.insert(0, "/opt/transfer")
    account = pwd.getpwnam("agent")
    if method in HOMES:
        os.chown("/orbit/agent", 0, 0)
        os.chmod("/orbit/agent", 0o700)
        Path("/orbit/agent/transfer").mkdir(mode=0o700)
    with socket.socket(socket.AF_UNIX) as peer:
        peer.connect(SOCKET)
        with peer.makefile("rb") as stream:
            for expected in STEPS:
                step, instruction = json.loads(stream.readline())
                if step != expected:
                    raise RuntimeError("Unexpected transfer step")
                launch(method, command, account, step, instruction)
                peer.sendall((step + "\n").encode())
            if stream.readline() != b"finished\n":
                raise RuntimeError("Incomplete transfer")


if __name__ == "__main__":
    if os.geteuid() != 0:
        raise PermissionError("Transfer supervisor requires root")
    if sys.argv[1] == "simulator":
        simulator()
    else:
        run(sys.argv[1], sys.argv[2:])
