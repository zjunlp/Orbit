# Shorten the first CPU example
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Let a new user get from installation to a calibrated example without running optional diagnostics first.

## Changes
Provide one copyable command chain in the READMEs. Keep creation separate from registration on the website so users can resume with an existing example. Move version, daemon and image diagnostics to troubleshooting and explain the optional preview on 0.3.0.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CPU Docker tutorial | published 0.3.0 and local build | passed | In separate fresh homes with spaces, each chain produced one synthetic calibration, four cleaned trials and two report revisions. Repeating the chain stopped at the existing directory. |
| Chromium and documentation | working tree | passed | English and Chinese, narrow and wide layouts, 56 clipboard comparisons, script-free fallback and six documentation tests. |

## Next / open issues
The exercise uses the local Python image and synthetic answers. It does not measure a real agent.
