"""Launch the packaged Orbit CLI with its Python-managed Node runtime."""

from importlib.util import find_spec
import os
from pathlib import Path
import shutil
import stat
import sys

_REPAIR = "Reinstall zjunlp-orbit and nodejs-wheel-binaries without using cached files."


def main():
    entry = Path(__file__).resolve().parent / "_payload" / "dist" / "cli.mjs"
    try:
        info = entry.stat()
    except OSError:
        info = None
    if not info or not stat.S_ISREG(info.st_mode) or not info.st_size or not os.access(entry, os.R_OK):
        sys.exit("Orbit's packaged CLI is missing, empty or unreadable. "
                 "Reinstall zjunlp-orbit without using cached files.")

    # Locate the bundled binary without importing the wheel's Python command wrappers.
    runtime = find_spec("nodejs_wheel")
    if not runtime or not runtime.origin or runtime.submodule_search_locations is None:
        sys.exit(f"Orbit's Node runtime package is missing or incomplete. {_REPAIR}")
    node_bin = Path(runtime.origin).resolve().parent / "bin"
    node = node_bin / "node"
    env = os.environ.copy()
    # An empty trailing PATH component would add the caller's working directory.
    inherited = env.get("PATH")
    env["PATH"] = f"{node_bin}{os.pathsep}{inherited}" if inherited else str(node_bin)
    # Adapters use /usr/bin/env python3. A uv tool or unactivated venv may be the only Python.
    venv_bin = str(Path(sys.prefix) / "bin")
    if (sys.prefix != sys.base_prefix and os.pathsep not in venv_bin
            and not shutil.which("python3", path=env["PATH"])
            and shutil.which("python3", path=venv_bin)):
        env["PATH"] += os.pathsep + venv_bin
    try:
        os.execvpe(str(node), [str(node), str(entry), *sys.argv[1:]], env)
    except FileNotFoundError:
        sys.exit(f"Orbit's Node runtime is missing. {_REPAIR}")
    except PermissionError:
        sys.exit(f"Cannot run {node}. Check execute permissions and mount options. {_REPAIR}")
    except OSError as error:
        sys.exit(f"Cannot start Orbit's Node runtime ({error}). {_REPAIR}")


if __name__ == "__main__":
    main()
