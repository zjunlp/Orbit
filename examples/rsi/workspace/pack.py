"""Package a dedicated relocatable Python prefix as an Orbit host Agent binary."""
import argparse
import gzip
import hashlib
import json
from pathlib import Path
import tarfile

SHELL = b'''#!/bin/sh
set -eu
if [ "$#" -eq 1 ] && [ "$1" = "--version" ]; then
  echo "orbit-workspace 1.4.0"
  exit 0
fi
base=/tmp
if [ -d /var/tmp ] && [ -w /var/tmp ]; then base=/var/tmp; fi
temp=$(mktemp -d "$base/.orbit-solver.XXXXXXXX")
tail -n +OFFSET "$0" | tar -xzmf - -C "$temp"
export SOLVER_SCRATCH="$temp"
exec "$temp/bin/python3.12" -I -B "$temp/driver.py" "$@"
exit 1
'''


def build(prefix, output):
    prefix = prefix.resolve(strict=True)
    if output.resolve().is_relative_to(prefix):
        raise ValueError("Keep output outside the runtime")
    driver = Path(__file__).with_name("agent.py")
    timing = driver.with_name("agent_timing.py")
    if not (prefix / "bin/python3.12").is_file():
        raise ValueError("Expected a relocatable Python 3.12 prefix")
    header = SHELL.replace(b"OFFSET", str(SHELL.count(b"\n") + 1).encode())
    with output.open("xb") as executable:
        executable.write(header)
        with gzip.GzipFile(filename="", fileobj=executable, mode="wb", mtime=0, compresslevel=3) as zipped:
            with tarfile.open(mode="w|", fileobj=zipped) as archive:
                for p in [driver, timing, *sorted(prefix.rglob("*"))]:
                    if p.is_symlink() or not (p.is_file() or p.is_dir()):
                        raise ValueError("Expected a link-free, dedicated runtime prefix")
                    if p.is_dir() or "__pycache__" in p.parts or p.suffix == ".pyc":
                        continue
                    name = "driver.py" if p == driver else p.name if p == timing else str(p.relative_to(prefix))
                    if name in ("driver.py", timing.name) and p not in (driver, timing):
                        raise ValueError(f"Reserved runtime path: {name}")
                    info = tarfile.TarInfo(name)
                    info.mode = 0o755 if p.stat().st_mode & 0o111 else 0o644
                    info.size = p.stat().st_size
                    with p.open("rb") as stream:
                        archive.addfile(info, stream)
    output.chmod(0o755)
    return hashlib.sha256(output.read_bytes()).hexdigest()


def definition(executable, framework, version, turns, tokens):
    env = {"SOLVER_VERSION": version, "SOLVER_TURNS": str(turns), "SOLVER_MAX_TOKENS": str(tokens)}
    if framework == "loop":
        env["HG_AGENT_TIMEOUT_S"] = "600"
    return {
        "name": "orbit-" + framework,
        "install": {"kind": "host", "binary": str(executable.resolve(strict=True)),
                    "mount": "/opt/orbit/workspace"},
        "command": {"run": ["/opt/orbit/workspace/" + executable.name, framework, "--", "{instruction}"],
                    "transcript": {"format": "atif", "glob": "orbit-trajectory.json"}},
        "auth": {"kinds": ["relay"], "secretEnv": {"relay": "SOLVER_API_KEY"},
                 "home": "/orbit/agent/" + framework, "homeEnv": "SOLVER_HOME",
                 "baseUrlEnv": "SOLVER_BASE_URL", "modelEnv": "SOLVER_MODEL"},
        "env": env,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("prefix", type=Path)
    parser.add_argument("out", type=Path)
    names = ("loop", "miniagent", "miniswe")
    for name in names:
        parser.add_argument(f"--{name}-version")
    parser.add_argument("--turns", type=int, default=32)
    parser.add_argument("--tokens", type=int, default=2048)
    args = parser.parse_args()
    selected = {name: getattr(args, name + "_version") for name in names if getattr(args, name + "_version")}
    if not selected:
        parser.error("Specify at least one solver version")
    if min(args.turns, args.tokens) < 1:
        parser.error("Budgets must be positive")
    args.out.mkdir(exist_ok=False, parents=True)
    binary = args.out / "orbit-workspace"
    print(build(args.prefix, binary))
    for name, version in selected.items():
        obj = definition(binary, name, version, args.turns, args.tokens)
        (args.out / f"{name}.json").write_text(json.dumps(obj, indent=2) + "\n")


if __name__ == "__main__":
    main()
