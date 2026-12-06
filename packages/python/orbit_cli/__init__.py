"""Launch the packaged Orbit CLI with its Python-managed Node runtime."""

import os
from pathlib import Path
import sys


def main():
    entry = Path(__file__).resolve().parent / "_payload" / "dist" / "cli.mjs"
    if not entry.is_file():
        sys.exit("Orbit's packaged CLI is missing. Build with pnpm pack:python or reinstall zjunlp-orbit.")
    try:
        import nodejs_wheel
    except ImportError:
        sys.exit("Orbit requires nodejs-wheel-binaries. Reinstall zjunlp-orbit with dependencies.")

    node_bin = Path(nodejs_wheel.__file__).resolve().parent / "bin"
    node = node_bin / "node"
    env = os.environ.copy()
    env["PATH"] = os.pathsep.join([str(node_bin), env.get("PATH", "")])
    try:
        os.execvpe(str(node), [str(node), str(entry), *sys.argv[1:]], env)
    except OSError as error:
        sys.exit(f"Cannot start Orbit's Node runtime: {error}")


if __name__ == "__main__":
    main()
