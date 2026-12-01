# HarnessGrad execution integration
branch: feat/harnessgrad-infra · status: completed · updated: 2026-12-02

## Goal
Run HarnessGrad RSI experiments through Orbit while preserving native evolution, sandboxing and scoring.

## Changes
- Add `orbit harnessgrad` and `--plan` over the existing process Run lifecycle; preserve upstream config/presets, methods, sandboxing and scoring. Package the Python bridge with the CLI.
- Add bounded JSON Run submission and authenticated binary artifact streaming through the existing API. Wait success now requires execution success and completed cleanup.
- Export allocated resource values, divide native subject limits across jobs and reject unavailable enforcement. Control output roots and propagate incomplete native execution as failure.
- Label native Docker networks/volumes, reuse service cleanup and remove owned committed snapshots before releasing leases. Update recovery doubles and integration waits to cover asynchronous cleanup.
- Document setup, Python/HTTP calling examples and explicit limits in the [guide](../guides/harnessgrad.md).

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Focused regression checks | working tree | passed | Submission, artifact bytes/errors, cleanup ownership, daemon HTTP and recovery; Docker doubles explicitly identified; benchmark integration waits for cleanup |
| Native RSI control | working tree | passed | Pinned upstream `9137d64c6002c46e2cc1a831a7fddc0b3811f26f`; mock actor with scripted candidate edit, H0 + two rounds; jobs=2 with real Bubblewrap/systemd limits and API evidence retrieval |
| Native Docker service control | working tree | passed | Upstream `verify_service` scripted fixture; real native observations, actor/service containers, internal networks and independent verification; H0 + one measurement |
| Failure/cancellation cleanup | working tree | passed | Real owned container/network/volume/committed-image cleanup; actual HarnessGrad cancellation with active actor/service; no owned leftovers, lease released afterwards |
| Native admission refusal | working tree | passed | Legacy mount-only `verify_exec` refuses missing backend observations upstream; Orbit retains exit 2 and evidence, never reports a valid score |
| pnpm verify | task commit | passed | Format/lint, types, boundaries, Python syntax, 49 script + 1082 Orbit + 210 Web tests and build; 32 opt-in tests skipped; declared CI Python dependencies in an isolated environment |
| Installed package smoke | task commit | passed | Offline install of the built tarball; HarnessGrad asset/plan argv, CLI, exports, daemon HTTP, Web and 19 real doctor checks |
| Live-model/GPU RSI | working tree | not_run | Development controls use no external model or GPU; full benchmark validity is not claimed |

## Next / open issues
Ready for review on the task branch. Native resume and aggregate host driver/verifier cgroups are outside the convenience bridge; upstream dataset admission requirements remain in force. Live-model/GPU studies need their own prepared resources and validation.
