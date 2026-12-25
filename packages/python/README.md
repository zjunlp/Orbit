# Orbit for pip and uv

[Project website](https://zjunlp.github.io/Orbit/?lang=en) · [Quickstart](https://github.com/zjunlp/Orbit#quickstart)

Orbit evaluates agents on your own machines and schedules CPU, memory and GPU resources for
recursive self-improvement (RSI). This package includes the same CLI, daemon and local Web UI
as the npm distribution.

Requires **Linux, Python 3.10+, Git and Docker** usable without sudo. GPU experiments also need
NVIDIA drivers and the NVIDIA Container Toolkit or CDI.

Choose one of the following commands to install directly from [PyPI](https://pypi.org/project/zjunlp-orbit/).

```bash
uv tool install zjunlp-orbit
```

```bash
python -m pip install zjunlp-orbit
```

Use a virtual environment for pip if your system Python is externally managed. Both installers
provide the same `orbit` command:

```bash
orbit config
orbit doctor
orbit resources
orbit web --open
```

The Web UI runs locally. Keep the printed login URL private.

`orbit config` shows storage paths without starting the daemon. Add `--json` for scripts.
New installations keep state in `~/.orbit` and large files in `~/.orbit/data`.
To use a separate disk, run `orbit config data /absolute/path/to/orbit-data` before your
first evaluation. Changing this setting does not move files. If the daemon is already
running, run `orbit daemon --stop` for the new path to take effect on the next start.
The npm, pip and uv commands share this [local data](https://github.com/zjunlp/Orbit/blob/main/docs/guides/local-data.md)
even when you replace the Python environment.

For a one-off invocation, use `uvx --from zjunlp-orbit orbit doctor`.
The PyPI distribution is `zjunlp-orbit`. The package named `orbit` belongs to a different project.

The wheel contains the existing JavaScript CLI, daemon, Web UI, skills, benchmark assets and
locked production dependencies. The separately maintained
[`nodejs-wheel-binaries`](https://github.com/njzjz/nodejs-wheel) dependency supplies Node 24.
No system Node/npm installation or runtime npm download is required. Node wheel platform
availability still applies; the launcher does not download or build a runtime on its own.
The Python launcher starts the same CLI and daemon used by the npm package.
Agent CLIs and Docker remain separate prerequisites for the features that use them.

To use the [evaluation SDK](https://github.com/zjunlp/Orbit/blob/main/docs/guides/rsi-evaluation.md)
from Python, install it in your study's Python 3.11+ environment after installing Orbit.
The SDK can reopen an evaluation by checkpoint and read scores and trajectories from a specific
report revision. The bundle also includes optional integrations for HarnessGrad and FlashRSI.

```bash
python -m pip install "$(orbit sdk-path)"
```

If you registered Harbor tasks on 0.2, [update those registrations](https://github.com/zjunlp/Orbit/blob/main/docs/guides/benchmark-resources.md#harbor-task-registrations)
before starting new evaluations on 0.3.

Upgrade with `uv tool upgrade zjunlp-orbit` or `python -m pip install --upgrade zjunlp-orbit`.
Run `orbit daemon --stop` before upgrading, then `orbit doctor` afterwards to start the new daemon.

## Build from this repository

The release build also needs the repository's Node/pnpm versions and Python's `build` package:

```bash
python3 -m pip install build uv
pnpm install --frozen-lockfile
pnpm pack:python
pnpm smoke:python dist/python/*.whl
uv tool install dist/python/*.whl
```

`pack:python` builds Orbit and stages the Python project with its payload in a temporary directory.
It produces a wheel and a source distribution in `dist/python/`. The source distribution already
includes the compiled payload, so rebuilding it needs only Python build tools. Building directly
from `packages/python/` is unsupported because the payload is deliberately not checked into Git.
The version comes from `packages/orbit/package.json` and is normalized for Python packaging.

[Usage](https://github.com/zjunlp/Orbit#readme) ·
[Release guide](https://github.com/zjunlp/Orbit/blob/main/docs/guides/releasing.md)
