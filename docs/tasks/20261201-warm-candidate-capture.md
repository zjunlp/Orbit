# Warm candidate capture and scoped artifacts
branch: feat/rsi-workflows · status: completed · updated: 2026-12-01

## Goal
Make outputs from repeated warm development commands easy to find and preserve as separate method bundles for independent evaluation.

## Changes
- Add create-only candidate bundle capture from a successful, settled warm step through the existing Run API and CLI, with a portable receipt and the existing method digest.
- Add Web capture fields, copyable output path/digest and an independent evaluation setup entry.
- Scope artifact listing before its file limit and expose directory navigation, preserving full Run-relative file paths and remote forwarding.
- Preserve the boundary between capture-time bytes, step-produced evidence and independent benchmark verification; no new candidate store or execution lifecycle.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Filesystem, API, CLI and Web regression tests | working tree | passed | Capture consistency, permissions, create-only publication, scoped traversal, remote forwarding, draft/receipt recovery and status errors; synthetic Run records are explicit. |
| Chromium workflow checks | working tree | passed | 8 environment/capture and 7 artifact-browser checks; explicit synthetic API, real filesystem traversal for artifacts; desktop and mobile light/dark views inspected. |
| Real warm capture / Docker | working tree | passed | 2 opt-in checks through a private daemon and local image: later source mutations preserve the captured copy; unsafe/uncertain exports rejected; task-owned containers cleaned and leases released. No model calls. |
| `PYTHONPATH=<temporary CI-matching Python dependencies> pnpm verify` | working tree | passed | Format, lint, types, boundaries, Python syntax, 1,466 tests and builds; 40 opt-in tests skipped. Existing large-file/chunk and dynamic-import warnings remain. |

## Next / open issues
Capture records current content and does not establish isolated editor provenance or evaluation validity. The host owner can change read-only files. Formal warm token aggregation and cross-Run pools remain outside this change; continuous RSI usability work continues separately.
