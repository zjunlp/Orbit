# Keep the mobile homepage introduction and actions in view
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Let visitors read how Orbit evaluates agents and schedules resources, then reach the
[quickstart](../index.html#start) or [example report](../index.html#report) on a short screen.

## Changes

- Compact the hero on short landscape screens and keep the original desktop layout.
- Avoid balancing command lines across the npm flag. Check all three installers in both locations.
- Load the stylesheet first and reserve high-priority artwork preloading for taller or wider screens.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local Chromium | 7e879065 + changes | passed | At 568 × 320 the English buttons moved from y=400–448 to 263–311. Both languages fit. At 320 px the npm flag and all installer package names stayed intact. All ten public-site cases passed with requests intercepted. |
| Chromium network events | 7e879065 + changes | passed | The 364,694-byte illustration went from High to Low initial priority at 568 × 320 and 320 × 568. It retained High priority at 390 × 844 and 1280 × 720. |
| Web types, Biome and documentation links | 7e879065 + changes | passed | Six documentation tests passed. |
| Public deployment and other engines | 7e879065 + changes | not_run | Offline Chromium only. |

## Next / open issues

The illustration still loads at its original size. Request priority does not measure network latency.
