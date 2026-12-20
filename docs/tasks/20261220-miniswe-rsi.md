# Editable mini-SWE-agent workspace and fixed HarnessGrad editor

branch: feat/miniswe-rsi · status: completed · updated: 2026-12-20

## Goal

Run editable mini-SWE-agent candidates with the Orbit workspace driver and use
a fixed copy as the HarnessGrad editor.

## Changes

- Validate the original MiniSWE package against HarnessGrad's source manifest.
  Package only the requested workspace drivers and register MiniSWE via the existing CLI contract.
- Preserve native tool calls, stop status, private checkpoints, token counts and timing.
  Use a separate editor launcher and scoped credentials. See the [workspace guide](../../examples/rsi/workspace/README.md).

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| pnpm verify | 9704014b + working tree | passed | Limited CPU affinity after a preparation timeout on the first attempt |
| Workspace and timing tests | same | passed | 24 tests including packaged CLIs with synthetic HTTP replies |
| Companion HarnessGrad checks | ff5c811 + working tree | passed | 131 focused tests and an isolated editor check with synthetic replies |
| HarnessGrad upstream editor | 3bc2d1a + working tree | passed | 213 focused tests and the same sandbox check with synthetic replies |
| Live model and benchmark execution | same | not_run | Preparation only |

## Next / open issues

Check the target provider and container path at the next authorized live calibration.
