# D3 · Attempt adoption and report publication
branch: codex/d3-evaluation-engine · status: completed · updated: 2026-12-15

## Goal
Recover an evaluation after interruption without rerunning the Agent or delivering a stale report.

## Changes
- Agreed on [attempts and publication](../evaluation-engine.md) with the D4 implementer in OpenShareBoard topic `d3-evaluation-engine` against `main@d98a70e8`.
- Accepted Runs and their Trial links commit together. Retain prior attempts, their origins and scoring history on adoption. Archive a rescore selection in one transaction.
- Publish after adopted Run cleanup, recover pending revisions from SQLite, and keep reads side-effect free. Expose the current and historical selectors to clients. The SDK validates the current revision before reading artifacts.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| pnpm verify | D3 | passed | Scripts 8 including 47 Python evaluation SDK cases, Orbit 1,534 passed and 49 skipped, Web 304. |
| Fault injection | D3 | passed | Real SQLite, synthetic adapters and admission. Lost acknowledgements, partial batch links, cancellation, rescore rollback, publication failure and restart. One R2, unchanged R1 bytes, zero GET writes. No reports rebuilt on restart with 10,000 already published jobs. |
| Docker and official Harbor | D3 | passed | BrowserGym 3 including regrade and cancellation. Run submission recovery, official Harbor result models and documentation links 23. |
| Workspace controls | D3 | passed | Isolated daemon, real CPU Docker, deterministic offline Harness. CLI and HarnessGrad on one Science task via official Harbor and one SWE-bench Verified task. Pinned exports, same solve and new verifier on SWE rescore, unchanged R1, all seven Runs cleaned and leases released. |
| Distribution | D3 | passed | Embodied SDK 211 including one skipped upstream checkout check. npm smoke, Python build, strict Twine check, pip and uv smoke. |
| GPU, remote worker loss, live models, D4 evidence integration | D3 | not_run | Local CPU controls only. D4 is developed separately. |

## Next / open issues
Integrate D4 against D3's verdict, adoption and revision selectors. Check pinned file identity and pagination jointly. Upgrade the daemon, CLI and SDK together for the full checks. The first upgrade audits existing results once. Retaining invalid attempts increases disk usage.
