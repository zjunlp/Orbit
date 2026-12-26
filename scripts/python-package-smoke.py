"""Install the real Python artifacts away from the checkout with pip and uv."""

import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from urllib.request import ProxyHandler, Request, build_opener
from zipfile import ZipFile

if sys.version_info >= (3, 11):
    import tomllib
    from importlib.metadata import distributions

HTTP = build_opener(ProxyHandler({}))
ROOT = Path(__file__).resolve().parents[1]
SDK_SOURCE = ROOT / "packages/orbit/assets/python"


def run(args, *, cwd, env, check=True):
    result = subprocess.run(
        [str(arg) for arg in args], cwd=cwd, env=env, text=True,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=180,
    )
    if check and result.returncode:
        raise RuntimeError(f"{args[0]} failed ({result.returncode}):\n{result.stdout}\n{result.stderr}")
    return result


def read_url(url, token=None):
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    with HTTP.open(Request(url, headers=headers), timeout=15) as response:
        assert response.status == 200
        return response.read().decode()


def check_package_doctor(report, status):
    """Match the npm smoke check without depending on a system Node runtime."""
    if (not isinstance(report, dict) or not isinstance(report.get("ok"), bool)
            or not isinstance(report.get("checks"), list)):
        raise AssertionError("Invalid doctor report")
    required = {"private state", "node", "orbit home", "orbit data", "git",
                "docker", "docker permissions", "nvidia-smi"}
    for check in report["checks"]:
        if (not isinstance(check, dict) or not isinstance(check.get("name"), str)
                or not isinstance(check.get("ok"), bool)
                or not isinstance(check.get("warn", False), bool)
                or not isinstance(check.get("detail"), str)):
            raise AssertionError("Invalid doctor check")
        name = check["name"]
        required.discard(name)
        if not check["ok"] and name not in {"docker", "docker data", "nvidia-smi"}:
            raise AssertionError(f"doctor failed: {name}")
        if name == "private state" and check.get("warn"):
            raise AssertionError("doctor reported unsafe private state")
    if required:
        raise AssertionError(f"doctor omitted {sorted(required)}")
    if report["ok"] != all(check["ok"] for check in report["checks"]):
        raise AssertionError("Inconsistent doctor result")
    if status != (0 if report["ok"] else 1):
        raise AssertionError("Unexpected doctor exit code")
    return report


def wait_for(predicate, message):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.1)
    raise AssertionError(message)


def install_sdk(sdk, python, directory, env, uv):
    if sys.version_info < (3, 11):
        print("SDK installation requires Python 3.11+, checking the bundled sources only", flush=True)
        return sdk
    source = directory / "read-only SDK"
    target = directory / "installed SDK"
    shutil.copytree(sdk, source, ignore=shutil.ignore_patterns("__pycache__"))
    original = set(source.rglob("*"))
    source.chmod(0o555)
    try:
        installer = [uv, "pip", "install", "--python", python] if uv else [python, "-m", "pip", "install"]
        run([*installer, "--no-index", "--find-links", directory.parent / "wheelhouse",
             "--target", target, source], cwd=directory, env=env)
    finally:
        source.chmod(0o700)
    assert set(source.rglob("*")) == original, "SDK installation left build files inside the CLI"
    package, = distributions(path=[str(target)])
    project = tomllib.loads((source / "pyproject.toml").read_text())["project"]
    assert package.name == "orbit-evaluation-sdk" and package.version == project["version"]
    assert not package.requires, "The evaluation SDK should install without runtime dependencies"
    expected = {p.relative_to(source) for package in ("orbit_evals", "orbit_rsi")
                for p in (source / package).rglob("*.py")}
    assert {p.relative_to(target) for p in target.rglob("*.py")} == expected
    for path in expected:
        assert (source / path).read_bytes() == (target / path).read_bytes(), path
    return target


def check_tutorial_registration(orbit, directory):
    tutorial = directory / "cpu tutorial"
    definition = tutorial / "benchmark.json"
    orbit("bench", "init", "demo", tutorial)
    orbit("bench", "add-file", definition, "--create-only")
    coverage = json.loads(orbit("bench", "coverage", "demo", "--json").stdout)
    assert coverage["supported"] == coverage["total"] == 1
    assert json.loads(orbit("bench", "jobs", "--json").stdout) == []
    assert json.loads(orbit("ps", "--all", "--json").stdout) == []
    print(f"{directory.name}: CPU tutorial registered without system python3, Jobs or Runs", flush=True)


def exercise(cli, python, directory, env, manifest, *, data_dir=None, uv=None):
    directory.mkdir()
    home = directory / "home"
    home.mkdir()
    state = home / ".orbit"
    endpoint = state / "daemon.json"
    runtime_env = {
        **{key: value for key, value in env.items() if not key.startswith("ORBIT_")},
        "HOME": str(home), "PATH": str(directory.parent / "system-bin"),
        "PYTHONNOUSERSITE": "1", "PYTHONPATH": "",
        "http_proxy": "http://127.0.0.1:9", "https_proxy": "http://127.0.0.1:9",
        "HTTP_PROXY": "http://127.0.0.1:9", "HTTPS_PROXY": "http://127.0.0.1:9",
        "NO_PROXY": "localhost,127.0.0.1", "no_proxy": "localhost,127.0.0.1",
        "npm_config_offline": "true", "NODE_PATH": "", "NODE_OPTIONS": "",
    }
    if data_dir is not None:
        runtime_env["ORBIT_DATA"] = str(data_dir)

    def orbit(*args, check=True):
        return run([cli, *args], cwd=directory, env=runtime_env, check=check)

    try:
        assert orbit("--version").stdout.strip() == manifest["version"]
        assert "bench" in orbit("--help").stdout
        assert orbit("nonexistent-smoke-command", check=False).returncode == 1
        module = run([python, "-m", "orbit_cli", "--version"], cwd=directory, env=runtime_env)
        assert module.stdout.strip() == manifest["version"]
        expected_data = data_dir or state / "data"
        assert orbit("config", "data").stdout.strip() == str(expected_data)
        assert not state.exists() and not expected_data.exists(), "Read-only commands created Orbit state"
        invalid = orbit("bench", "run", "demo", "-m", "empty", "--seeds", "0", check=False)
        assert invalid.returncode == 1 and not invalid.stdout
        assert len(invalid.stderr.splitlines()) == 1 and invalid.stderr.startswith("orbit: bench run: --seeds: ")
        assert not state.exists() and not expected_data.exists(), "Invalid submission created Orbit state"
        literal = "literal ; $() ' \" argument"
        project = directory / literal
        project.mkdir()
        orbit("data", "add", "argv-control", str(project))
        assert state.stat().st_mode & 0o777 == 0o700
        assert endpoint.stat().st_mode & 0o777 == 0o600
        assert orbit("config", "data").stdout.strip() == str(expected_data)
        assert not expected_data.exists() or not any(expected_data.iterdir()), "Premature data directories"
        assert not any(project.iterdir()), "Dataset registration wrote into the source directory"
        if data_dir is not None:
            assert not (state / "data").exists(), "Ignored ORBIT_DATA"
        datasets = json.loads(orbit("data", "ls", "--json").stdout)
        assert any(item["name"] == "argv-control" and item["path"] == str(project) for item in datasets)
        for command in ["harnessgrad", "harnessgrad-result", "harnessgrad-task"]:
            removed = orbit(command, check=False)
            assert removed.returncode == 1 and "unknown command" in removed.stderr
        assert "--request-id" in orbit("submit", "--help").stdout
        sdk = Path(orbit("sdk-path").stdout.strip())
        for name in ["pyproject.toml", "orbit_evals/client.py", "orbit_evals/protocol.py",
                     "orbit_evals/checkpoint.py", "orbit_evals/portable.py",
                     "orbit_rsi/_binding.py",
                     "orbit_rsi/flashrsi/candidate.py",
                     "orbit_rsi/harnessgrad/candidate.py",
                     "orbit_rsi/flashrsi/provider.py",
                     "orbit_rsi/harnessgrad/provider.py",
                     "orbit_evals/adapters/harnessgrad.py", "orbit_evals/adapters/flashrsi.py"]:
            source = ROOT / "integrations/rsi" if name.startswith("orbit_rsi/") else SDK_SOURCE
            assert (sdk / name).read_bytes() == (source / name).read_bytes(), name
        installed = install_sdk(sdk, python, directory, env, uv)
        run([python, "-I", "-B", "-S", "-c", "import sys; sys.path.insert(0, sys.argv[1]); "
             "from orbit_evals import EvaluationClient, feedback_samples; from orbit_evals.adapters import harnessgrad, flashrsi; from orbit_rsi.harnessgrad import create_provider; from orbit_rsi.flashrsi import create_evaluator",
             installed], cwd=directory, env=runtime_env)
        payload = sdk.parents[2]
        assert payload.name == "_payload" and payload.resolve().is_relative_to(directory.parent.resolve())
        with (payload.parent / "package.json").open("x") as neighbour:
            json.dump({"name": manifest["name"], "version": "0.0.0-neighbour"}, neighbour)
        assert orbit("--version").stdout.strip() == manifest["version"]
        sibling = payload.parent / "assets/python"
        sibling.mkdir(parents=True)
        (sibling / "pyproject.toml").write_text('[project]\nname = "unrelated"\n')
        assert Path(orbit("sdk-path").stdout.strip()) == sdk
        assert (payload / "LICENSE").is_file()
        notices = (payload / "dist/web/THIRD_PARTY_LICENSES.md").read_text()
        assert "SIL OPEN FONT LICENSE" in notices
        assert (payload / "node_modules/@larksuiteoapi/node-sdk/LICENSE").is_file()
        for executable in manifest["publishConfig"]["executableFiles"]:
            assert os.access(payload / executable, os.X_OK), executable
        for skill in ["orbit", "orbit-bench"]:
            assert (payload / "dist/plugin/skills" / skill / "SKILL.md").is_file()
        doctor = orbit("doctor", "--json", check=False)
        report = check_package_doctor(json.loads(doctor.stdout), doctor.returncode)
        print(f"{directory.name}: doctor {'passed' if report['ok'] else 'prerequisites missing'} ({len(report['checks'])} real probes)", flush=True)
        resources = json.loads(orbit("bench", "resources", "--json").stdout)
        catalog = json.loads(orbit("bench", "catalog", "--static", "--json").stdout)
        ids = sorted(recipe["id"] for recipe in resources["recipes"])
        assert ids == sorted(benchmark["id"] for benchmark in catalog["supported"])
        assert "terminal-bench-2-1" in ids
        guide = orbit("bench", "resources", "textarena", "--guide").stdout.strip()
        assert guide == (payload / "dist/bench-assets/docs/guides/textarena.md").read_text().strip()
        assert shutil.which("python3", path=runtime_env["PATH"]) is None
        check_tutorial_registration(orbit, directory)
        info = json.loads(endpoint.read_text())
        read_url(f"{info['url']}/api/v1/health", info["token"])
        html = read_url(info["url"])
        assets = set(re.findall(r'(?:src|href)="(/assets/[^" ]+)"', html))
        assert assets, "Web page must reference bundled assets"
        web = payload / "dist/web"
        assets.update(f"/assets/{path.name}" for path in (web / "assets").iterdir())
        for css in web.glob("assets/*.css"):
            assets.update(re.findall(r"/assets/[\w.-]+", css.read_text()))
        for asset in assets:
            expected = (web / asset.lstrip("/")).read_bytes()
            with HTTP.open(info["url"] + asset, timeout=15) as response:
                assert response.status == 200
                assert response.headers.get("Cache-Control") == "private, max-age=31536000, immutable", asset
                assert response.read() == expected, asset
        print(f"{directory.name}: CLI, argv, module, assets, daemon and Web passed without system Node/npm", flush=True)
    finally:
        if endpoint.exists():
            orbit("daemon", "--stop")
            wait_for(lambda: not endpoint.exists(), "Private smoke daemon did not stop")

    # exec preserves the CLI PID and lets SIGTERM reach the real foreground daemon.
    with (directory / "foreground.log").open("w") as log:
        process = subprocess.Popen([str(cli), "daemon"], cwd=directory, env=runtime_env, stdout=log, stderr=log)
        try:
            wait_for(lambda: endpoint.exists() or process.poll() is not None, "Foreground daemon did not start")
            assert process.poll() is None, (directory / "foreground.log").read_text()
            assert json.loads(endpoint.read_text())["pid"] == process.pid
            assert json.loads(orbit("data", "ls", "--json").stdout) == datasets
            orbit("data", "rm", "argv-control")
            process.send_signal(signal.SIGTERM)
            assert process.wait(timeout=15) == 0
            assert not endpoint.exists()
        finally:
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=15)
    print(f"{directory.name}: storage, restart, SIGTERM and daemon cleanup passed", flush=True)


def main():
    if len(sys.argv) != 2:
        sys.exit("Usage: pnpm smoke:python dist/python/zjunlp_orbit-<version>-py3-none-any.whl")
    wheel = Path(sys.argv[1]).resolve()
    uv = shutil.which("uv")
    if not uv:
        sys.exit("Install the test prerequisites with python3 -m pip install build uv")
    with ZipFile(wheel) as archive:
        manifest = json.loads(archive.read("orbit_cli/_payload/package.json"))
        for name in archive.namelist():
            files = Path(name).parts
            assert "__pycache__" not in files and not name.endswith(".pyc"), name
            assert not any(part == ".env" or part.startswith(".env.") for part in files), name
        assert not any("/.pnpm" in name or name.endswith("/.modules.yaml") for name in archive.namelist())
    sdist = wheel.with_name("-".join(wheel.name.split("-")[:2]) + ".tar.gz")
    assert sdist.is_file(), f"Source distribution missing: {sdist}"
    with tempfile.TemporaryDirectory(prefix="orbit-python-smoke-") as temporary:
        temp = Path(temporary)
        env = {**os.environ, "UV_TOOL_DIR": str(temp / "tools"), "UV_TOOL_BIN_DIR": str(temp / "bin")}
        system_bin = temp / "system-bin"
        system_bin.mkdir()
        for command in ["sh", "bash", "env", "git", "docker", "nvidia-smi", "df", "ps", "uname"]:
            executable = shutil.which(command)
            if executable:
                (system_bin / command).symlink_to(executable)
        # Rebuild the sdist in isolation, then install that wheel with real pip.
        rebuilt = temp / "rebuilt"
        run([sys.executable, "-m", "pip", "wheel", "--no-deps", "--wheel-dir", rebuilt, sdist], cwd=temp, env=env)
        rebuilt_wheel, = rebuilt.glob("*.whl")
        wheelhouse = temp / "wheelhouse"
        sdk_build = []
        if sys.version_info >= (3, 11):
            sdk_build = tomllib.loads((SDK_SOURCE / "pyproject.toml").read_text())["build-system"]["requires"]
        run([sys.executable, "-m", "pip", "download", "--only-binary=:all:", "--dest", wheelhouse,
             wheel, *sdk_build], cwd=temp, env=env)
        venv = temp / "pip-env"
        run([uv, "venv", "--seed", "--python", sys.executable, venv], cwd=temp, env=env)
        python = venv / "bin/python"
        run([python, "-m", "pip", "install", "--no-index", "--find-links", wheelhouse, rebuilt_wheel], cwd=temp, env=env)
        exercise(venv / "bin/orbit", python, temp / "pip", env, manifest)
        # uv tool must expose just Orbit, without requiring global Node/npm commands.
        run([uv, "tool", "install", "--python", sys.executable, "--no-index", "--find-links", wheelhouse, wheel], cwd=temp, env=env)
        assert [path.name for path in (temp / "bin").iterdir()] == ["orbit"]
        exercise(temp / "bin/orbit", temp / "tools/zjunlp-orbit/bin/python", temp / "uv", env, manifest,
                 data_dir=temp / "external data", uv=uv)
        run([uv, "tool", "uninstall", "zjunlp-orbit"], cwd=temp, env=env)
        assert not (temp / "bin/orbit").exists()
    print("Python package smoke passed: wheel + sdist, pip + uv tool install, private runtime and cleanup")


if __name__ == "__main__":
    main()
