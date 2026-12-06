"""Build a disposable offline image for FlashRSI's unchanged native bootstrap."""
import argparse
import json
from pathlib import Path
import shutil
import zipfile

from rsi_e2e import command, initialize, write


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--uv-wheel", type=Path, required=True)
    parser.add_argument("--pyyaml-wheel", type=Path, required=True)
    parser.add_argument("--python-runtime", type=Path, required=True,
                        help="uv-managed CPython 3.12 Linux runtime directory")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--orbit", nargs="+", default=["orbit"])
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=False)
    root = args.output.resolve()
    with zipfile.ZipFile(args.uv_wheel) as wheel:
        executable, = [name for name in wheel.namelist() if name.endswith("/scripts/uv")]
        (root / "uv").write_bytes(wheel.read(executable))
    (root / "uv").chmod(0o755)
    version = command([root / "uv", "--version"])
    assert version.startswith("uv 0.11.4"), version
    runtime = args.python_runtime.resolve()
    assert runtime.name.startswith("cpython-3.12."), runtime
    shutil.copytree(runtime, root / "runtime", symlinks=True)
    (root / "wheels").mkdir()
    shutil.copyfile(args.pyyaml_wheel, root / "wheels" / args.pyyaml_wheel.name)
    (root / "Dockerfile").write_text(
        "FROM python:3.12-slim\n"
        "COPY uv /opt/flashrsi-lite/bin/uv\n"
        f"COPY runtime /opt/native-python/{runtime.name}\n"
        "COPY wheels /wheels\n"
        "ENV UV_OFFLINE=true UV_NO_INDEX=true UV_FIND_LINKS=/wheels UV_PYTHON_INSTALL_DIR=/opt/native-python\n")
    initialize(root)
    result = json.loads(command([*args.orbit, "run", "--project", root, "--dockerfile", root / "Dockerfile",
        "--cpus", "1", "--mem", "1", "--timeout", "5", "--wait", "--json", "--",
        "/opt/flashrsi-lite/bin/uv", "--version"]))
    if isinstance(result, list):
        result = result[0]
    assert result["state"] == "succeeded" and result["cleanup"] == "done", result
    write(root.parent / (root.name + "-run.json"), result)
    print(result["image"], flush=True)


if __name__ == "__main__":
    main()
