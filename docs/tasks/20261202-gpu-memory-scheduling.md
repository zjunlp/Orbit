# Schedule GPU experiments by reserved memory and live capacity
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Allow experiments with a declared GPU-memory reservation to share a card with sufficient remaining capacity, while preserving exclusive allocations, startup reservations, cleanup ownership and understandable CLI/Web queue feedback.

## Changes
Implemented and reviewed in the existing contracts, allocator, role leases, resource API, CLI and Web.
- The existing probe marks a card busy at 1 GiB and the allocator excludes every leased GPU. gpuMemGB is currently a minimum physical card-size constraint, not a persisted memory reservation.
- Reuse capacity filtering and best-fit packing, extending existing role matching and leases rather than importing another scheduler/runtime.
- Keep legacy requests exclusive; explicit per-card shared reservations must fit both measured remaining memory and retained reservations, including not-yet-visible startup allocations. Preserve capacity for driver overhead.
- Carry reservation identities through contracts, benchmark overrides, local/remote placement, CLI and Web; never advertise a reservation as a driver-enforced memory limit.
- Cover cleanup/restart, incomplete process attribution, heterogeneous role constraints and old records. Explain actual headroom and blockers in Resources and preflight.

Research sources (official documentation, accessed 2026-12-02):
- [Kubernetes resource bin packing](https://kubernetes.io/docs/concepts/scheduling-eviction/resource-bin-packing/): filter for fit, then score capacity utilization to reduce fragmentation.
- [Ray accelerator scheduling](https://docs.ray.io/en/latest/ray-core/scheduling/accelerators.html): pack fractional accelerator requests; application memory use still needs explicit control.
- [NVIDIA GPU sharing](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/gpu-sharing.html): time slicing does not provide the hardware memory/fault isolation of MIG.
- [NVIDIA DRA allocation](https://dra-driver-nvidia-gpu.sigs.k8s.io/docs/concepts/gpu-allocation/): consumable capacity, time slicing, MPS and MIG are distinct mechanisms with different prerequisites.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Current-state reproduction | d055deb + scenario UI work | passed | Read-only real device probe and production allocator confirm an externally occupied card with enough remaining memory is rejected. No loads started, GPUs reserved or external processes changed. Machine-specific details retained outside the checkout. |
| Allocation and lease regression | working tree | passed | Synthetic telemetry checks cover startup reservations, measured attribution, overuse, exclusive/shared conflicts, headroom, pins, packing, role matching, serialization, service consumers, benchmark condition preservation, CLI parsing and old workers. Missing/invalid telemetry rejects shared placement. |
| CLI/API/Web workflow | working tree | passed | Real Chromium with synthetic API/telemetry and production capacity: all holders, no double charge, both mobile themes, retained shared budget and exact preflight input. Initial checks found a duplicate-link selector, actual existing mobile table overflow and an ambiguous select label; corrected and rerun. Mobile process rows are readable. |
| Real GPU check | working tree | passed | Two real task-owned Orbit Docker Runs, same pinned GPU, distinct CUDA contexts, 16 MiB allocation each, overlapping active reservations, daemon restart retaining containers/leases, natural successful exit, cleanup done, released leases and absent containers. No kernels/model. The first suite failed because cleanup used expect.poll outside a test; replaced the fixture polling and verified the prior containers were already absent. Corrected basic and restart checks passed. |
| Full pnpm verify | working tree | passed | Final full run: format, lint, types, boundaries, 1741 tests passed / 44 conditionally skipped, build. Earlier attempts exposed an incomplete typed Job fixture and missing await in the CLI test; fixed both test issues before the final run. |
| Canonical Orbit skill | working tree | passed | Added sharing estimates/CLI guidance; skill validator passed. |
| Final review | working tree | passed | Complete staged diff reviewed, including contracts, live/retained capacity accounting, execution-condition compatibility, Web holders and validation boundaries. |

## Next / open issues
This iteration is complete. External allocations can change after probing; scheduling reservations are not hardware isolation. Continue broader product review after this priority change.
