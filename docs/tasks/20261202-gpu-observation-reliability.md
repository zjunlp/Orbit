# Preserve unlisted GPU occupancy and unknown measurements
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Keep shared GPU capacity usable while preventing exclusive placement and queue protection from treating missing or partial memory evidence as an idle card.

## Changes
- Retain the maximum of whole-card used memory and listed compute-process usage. Partial process visibility must not erase other observed occupancy.
- Reject explicitly invalid memory measurements for exclusive placement as well as sharing, retaining legacy exclusive reports without the newer reliability flag. Queue protection does not invent recoverable GPU capacity from an invalid reading.
- Reject malformed GPU identity/physical-capacity rows; keep invalid used-memory values nonnegative and marked unreliable. CPU-only work remains usable.
- CLI/Web distinguish unknown memory from external occupancy and hide the false idle-memory bar; existing leases remain visible.

[NVIDIA nvidia-smi documentation](https://docs.nvidia.com/deploy/nvidia-smi/index.html), consulted 2026-12-02, distinguishes compute-process queries from whole-card frame-buffer usage and marks unsupported measurements N/A. This change retains the existing capacity allocator and lease ledger.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Targeted reproductions | cb3effd + tests | failed (expected) | Five regressions reproduced erased whole-card occupancy, invalid-memory exclusive placement and an unsupported queue claim. Explicit synthetic telemetry, real allocator/scheduler/SQLite. |
| Targeted regression checks | working tree | passed | 34 checks in full verify cover probe parsing, partial/racing observations, exclusive/shared placement, model constraints, legacy reports, CLI output and queue protection. Telemetry/launch doubles are explicit. |
| Real Docker/CUDA | working tree | passed | Two task-owned containers on the same occupied GPU, 16 MiB each, whole-card/process occupancy invariant, retained leases across daemon restart, successful exit and confirmed cleanup. No kernels or model. |
| Browser workflow | working tree | passed | Ten check groups in real Chromium with explicit synthetic API/GPU reports; unknown memory, existing owners retained after telemetry failure, mobile rendering and existing sharing/queue workflows. Screenshots reviewed. |
| Full pnpm verify | working tree | passed | Format, lint, types, boundaries, 1766 passed / 45 conditional skips, Web and CLI builds; exit 0. |

## Next / open issues
Hidden/invalid driver reports were not forced on the live host; those branches use explicit fixtures. Real sharing/restart/cleanup passed, but no model workload or real multi-machine check was run. Reservations remain scheduling estimates, not enforced GPU memory limits.
