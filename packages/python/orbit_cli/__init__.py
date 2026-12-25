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
    # An empty trailing PATH component would add the caller's working directory.
    inherited = env.get("PATH")
    env["PATH"] = f"{node_bin}{os.pathsep}{inherited}" if inherited else str(node_bin)
    try:
        os.execvpe(str(node), [str(node), str(entry), *sys.argv[1:]], env)
    except FileNotFoundError:
        sys.exit("Orbit's Node runtime is missing. Reinstall zjunlp-orbit with dependencies.")
    except OSError as error:
        sys.exit(f"Cannot start Orbit's Node runtime: {error}")


if __name__ == "__main__":
    main()
