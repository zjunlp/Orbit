# Release, recovery and evaluation regressions
branch: fix/main-audit · status: completed · updated: 2026-12-24

## Goal

Resolve the 14 review findings against `9ff46d05` and remove machine-specific examples.

## Changes

- Filter packaged assets and inspect the archives. Preserve cancellation during recovery and
  hold leases until cleanup is confirmed. Preflight reruns and recover interrupted batches
  with `--resume`. Distinguish wait failures from rejected submissions and export every folder page.
- Require compatible metrics and benchmark identities for pairing. Preserve both columns on
  name collisions. Keep Agent versions and feedback settings in Web. Check SDK reports against
  the original task selection. Separate candidate versions when estimating contention.
- Resolve relative home paths before changing directories. Use available dataset paths for
  placement and reject incompatible static partition requests on both ends of a remote dispatch.
  Remove personal paths, proxy defaults and obsolete checkout examples.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| `pnpm verify` | 9ff46d05 + fixes | passed | 2,319 tests passed, 61 skipped. Format, lint, types, boundaries and build passed. |
| Python SDKs | same | passed | Evaluation 80 passed, Embodied 210 passed and 1 skipped |
| Package checks | same | passed | npm install, 64 guides, wheel and source build, strict metadata, pip and uv installs, archive inspection |
| Web assets | same | passed | All 69 files matched in each archive. Installed responses matched HTML and CSS references. Test packages missing the icon or fonts failed as expected. |
| Docker | same | passed | Three CPU cases covering snapshots, failure cleanup and cancellation |
| Browser | same | passed | Chromium comparison and preparation flows with simulated HTTP responses |
| Recovery and placement | same | passed | Local process output and exit files, simulated Docker failures and remote workers |
| Live multi-host, GPU and paid evaluations | same | not_run | No production experiments used |

## Next / open issues

Keep the original request and retained jobs when resuming a batch. Jobs expanded before this
change may lack the original selection needed to reconstruct a lost SDK receipt.
