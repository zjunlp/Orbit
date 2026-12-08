# SWE-bench Verified and live HarnessGrad evaluation
branch: feat/swebench-verified-rsi · status: completed · updated: 2026-12-07

## Goal
Support official SWE-bench Verified through Orbit-owned benchmark execution and grading, and validate native HarnessGrad candidate improvement, feedback and resource cleanup.

## Changes
- Bind Verified to the original official dataset revision and full canonical content; keep missing instance images explicitly unsupported.
- Reuse pinned upstream evaluation scripts, patch application and F2P/P2P decisions in fresh verifier Runs. Preserve official image setup commits, and reject incomplete evaluation as invalid rather than a measured zero.
- Keep private test scripts and reference patches out of candidate artifacts. Return public official diagnostics and Run provenance to HarnessGrad.
- Support an explicit hash-bound, certificate-only trust update for old Requests images. Freeze the same bundle for solve and verify; reject certificate-patch conflicts and changed-input rescores. TLS verification remains enabled.
- Publish the same local-solution policy to candidate instructions and framework task metadata. Preserve the original issue verbatim and bind saved input to the policy; instructions and trace review do not constitute an egress firewall.
- Provide a resource-managed native upstream parity helper with pinned images, owned container labels and confirmed cleanup.
- Keep the process wrapper alive while its foreground command handles termination, allowing framework cancellation to reach active Bench jobs before the existing forced-stop deadline.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Adapter and official parser regression | working tree | passed | 44 Python checks and 3 TS adapter contracts; synthetic subprocess/log fixtures are explicit, real pinned scorer used separately |
| Official calibration and native parity | working tree | passed | Sampled real Docker reference/empty controls and a real model patch; native per-test results agree under the same declared certificate adjustment |
| Parent cancellation | working tree | passed | Real framework controller and Docker child on an explicit offline fixture; cancellation propagated and all owned resources released |
| Process lifecycle regression | working tree | passed | Real Linux process groups; Docker calls explicitly doubled; cooperative and forced termination covered |
| Live framework integration | working tree | passed | Real solver and improver calls, native candidate edits, independent train/held-out evaluation and result handoff; model configuration and access traces audited, cleanup confirmed. Private experiment results remain outside Git |
| Full verification | working tree | passed | `VITEST_MAX_WORKERS=1 PYTHONPATH=/tmp/orbit-rsi-python-deps pnpm verify`: 1,729 passed, 46 conditional skips; format, lint, types, boundaries and build passed |

## Next / open issues
Companion HarnessGrad fixes validate Pi model metadata before publishing identity, control its native thinking/output options, and retain conservative CLI usage evidence. Its 115 related regressions passed; an unchanged pre-existing R1 import-boundary failure remains, independently reproduced against its baseline.

Sampled checks do not establish full-suite parity or method efficacy. Certificate adjustment is an explicit environment condition, not an unchanged-image reproduction. The access policy is advisory plus audited traces, not hard egress control; full-suite, GPU-model and statistical efficacy checks were not run. Native SICA requires confidence intervals for statistical incumbent selection; the evaluation-provider contract does not currently supply them.
