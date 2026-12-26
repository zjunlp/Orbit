# Register the CPU tutorial with a private Python
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Let a pip or uv installation register the default tutorial when the shell has no
`python3`. The adapter uses `/usr/bin/env python3` on the daemon host.

## Changes

- Append the launcher's virtual environment to the child process PATH only when it
  supplies a missing `python3`. Preserve the user's existing interpreter and tools.
- Check default tutorial registration, 1/1 task coverage and empty Job and Run lists
  in the npm, pip and uv smoke tests. Docker calibration remains opt-in.
- Check the image and shell Python independently in both languages. Explain the
  difference between the released CLI and a wheel built from this checkout.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Isolated CLI | before fix | failed | The local tarball with workspace dependencies created a tutorial. Registration failed with adapter exit 127 when PATH lacked python3. |
| Tutorial registration | working tree | passed | Ran both smoke registration checks against the source CLI. Standard and uv virtual environments used a fixture wheel layout with real Node. Manual and automatic daemon startup both worked without system Node or Python on PATH. No Jobs or Runs were created. |
| Focused checks | working tree | passed | 17 package tests, six docs tests, scripts and Web types, Biome and Python syntax. |
| Local Chromium | working tree | passed | Verified the copied diagnostics in both languages, including manual selection without the clipboard API. External requests were intercepted. |
| Fresh packages | working tree | passed | Installed the local npm tarball and the wheel with pip and uv. Each reported 1/1 supported tasks, no Jobs or Runs and 21 doctor probes. Python installs had no system Python, Node or npm on PATH. Both Python distributions passed strict metadata checks. |
| CPU Docker | working tree | passed | The npm install ran calibration, rescoring and a restart. Upgrade checks retained evidence and refused a different disk. |

## Next / open issues

The daemon reads PATH at startup. Restart it after changing the interpreter environment.
