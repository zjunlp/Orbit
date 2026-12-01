# Attribute service GPU memory to its parent Run
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Make shared GPU admission account for service and benchmark child memory within the owning Run's reservation, with clear CLI/Web ownership and unchanged cleanup guarantees.

## Changes
- Read orbit.parent when orbit.run is absent in the existing Docker process lookup, matching executor/shim labels and reconciliation precedence.
- Retain conservative unknown behavior and the existing lookup cache. CLI shows both Run and container; Web uses its existing container metadata and parent Run link.
- Add process-attribution, admission/CLI, browser and bounded real service checks.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Initial attribution reproduction | 1d253ee + tests | failed (expected) | Three explicit /proc/Docker fixture cases showed null ownership for services and benchmark children, including refreshed records. |
| Targeted probe/allocation checks | working tree | passed | Initial 25 tests; parent attribution, capacity, main-label precedence, unavailable Docker and unknown processes. |
| Initial type check | working tree | failed | The new integration fixture attempted an unsupported per-service gpuIds field. Replaced it with the existing daemon ORBIT_GPUS allowlist before any GPU execution. |
| Format/types/boundaries | working tree | passed | Corrected pnpm check. |
| Real GPU service ownership/cancellation | working tree | passed | Isolated Orbit daemon limited to one reviewed unleased card. Service CUDA context allocated 16 MiB under a 2 GiB reservation; real process attribution, capacity accounting, cancellation, child removal and lease release verified. No kernels or model. |
| Chromium resource workflows | working tree | passed | Fourteen workflow groups with explicit API/telemetry fixtures; service container metadata and parent Run navigation, shared capacity, queues and 320/390/900 px light/dark layouts. Screenshots reviewed. |
| Full pnpm verify | working tree | passed | Exit 0: format/lint/types/boundaries, 1858 tests and production builds; 53 opt-in tests skipped. |
| Full benchmark / two-machine execution | working tree | not_run | This bounded fix exercises the common Docker ownership path; benchmark-child label variants use explicit fixtures. No full benchmark or separate-machine workload was needed for this check. |

## Next / open issues
Continue reviewing GPU request/candidate reuse and recovery workflows. This fixes attribution; reservations still do not enforce hardware GPU memory isolation, and new containers can remain unattributed until the existing cache refreshes.
