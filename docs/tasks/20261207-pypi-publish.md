# PyPI publication from GitHub Releases
branch: feat/pypi-publish · status: completed · updated: 2026-12-07

## Goal
Publish `zjunlp-orbit` from `zjunlp/Orbit` GitHub Releases using PyPI Trusted Publishing.

## Changes
- Add `publish-pypi.yml` with a release-tag check, existing verification/build/install checks and an artifact handoff to a separate OIDC publishing job.
- Restrict release jobs to the upstream repository; scope `id-token: write` to the publishing job in the `pypi` environment and pin actions to upstream commits.
- Document the exact Trusted Publisher fields, first-release setup and interaction with the independent npm workflow.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Workflow lint and release guard | working tree | passed | actionlint 1.7.12; matching release tag accepted, mismatched and unprefixed tags rejected |
| pnpm verify | working tree | passed | Format, lint, types, boundaries, 1,707 tests and build; 46 opt-in tests skipped |
| Python SDK tests | working tree | passed | 211 tests run, one skipped; uses the existing explicit test fixtures |
| Python packaging, metadata and installation smoke | working tree | passed | Real wheel/sdist build, strict twine checks, sdist rebuild, pip/uv installation, CLI/API/Web, PID/signals and private-daemon cleanup with Python 3.10; no container/GPU/model experiment |
| GitHub OIDC and PyPI upload | — | not_run | Requires external publisher/environment setup and an actual release |

## Next / open issues
- Configure the documented publisher/environment and merge the workflow before the first release; the live GitHub OIDC/upload path remains unverified.
