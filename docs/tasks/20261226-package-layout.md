# Locate files from the running Orbit package
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep a missing component local to one installation. A neighbouring package must never supply
the version, workbench or worker for this installation.

## Changes

- Derive the source and distribution layouts once in `lib/package.ts`. Use the current manifest
  for the version, retaining the standalone worker's build-time version.
- Reject redirected, missing or empty worker files before SSH. Keep the CLI API available
  when the Web build is absent, with reinstall instructions at root and deep links.
- Share the layout with the [SDK](20261226-sdk-path.md) and [benchmark assets](20261226-benchmark-assets.md).

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Source, npm and Python layouts | working tree | passed | Seven synthetic cases with neighbouring packages, missing files, empty files and links. |
| HTTP, SDK, worker and CLI | working tree | passed | 122 tests across eight files, including loopback daemons and real shell command parsing. Cluster integration uses test doubles. |
| Offline packages | working tree | passed | npm, pip and uv installed the built distributions. The actual version, SDK, Web files and cache headers were correct with an unrelated parent manifest and Python project. |
| Absent and restored Web build | working tree | passed | Real loopback daemon using a temporary npm install and extracted wheel payload. With a neighbouring Web build present, moving the packaged UI aside produced 503 on root and deep links, 404 on assets and 200 on authenticated health. Restoring it and restarting recovered both pages. |

## Next / open issues

No remote worker deployment. Standalone worker entry selection was tested locally.
