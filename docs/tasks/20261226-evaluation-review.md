# Reviewing Trial failures through cancellation and rescoring
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Show what is happening to unfinished Trials after a cancellation and keep the remaining failures reachable when one result changes.

## Changes

- Block duplicate Job cancellation while awaiting a reply, refresh after success or error and distinguish unfinished work from a later manual rescore.
- Use the shared Run snapshot for visible active phases. Show cancellation requests, execution and cleanup separately, including on narrow screens. Runs awaiting cancellation stay searchable and no longer count as waiting for resources in Evaluations.
- If a refresh moves the open Trial outside the selected filters, keep its position for navigation. Count and link only matching Trials. Keep the original filter, report and page rules.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Production Chromium reproduction | before changes | failed | Two clicks sent two cancellation requests. A stopping Run still appeared to be waiting for a GPU and the Job claimed to be rechecking output. After one of 99 invalid Trials passed, all navigation links disappeared. |
| Chromium with synthetic HTTP and a 5,000-Trial Job | working tree | passed | `long-history` covered failed cancellation and retry, duplicate protection, zero extra Run reads for the list, pending cleanup, genuine rescores on cancelled Jobs and keyboard navigation across the 50-Trial page boundary at 320 px. |
| Chromium list and report regressions | working tree | passed | `evaluation-list` and `report-workspace` covered the queue signal, finding stopping Runs, pinned evidence, report downloads, retries and rescore guards. |
| Web typecheck, Biome, isolated production build and Vitest | working tree | passed | 49 tests across six suites. |
| Production Chromium, CLI, daemon and CPU Docker | working tree | passed | `test:browser:report-live` checked both report downloads after 12 tutorial Runs. One UI cancellation removed the running container and released its lease. Two queued siblings never started or leased resources. All three Trials confirmed cleanup. |

## Next / open issues

The daemon determines which Trials can be rescored. While Run metadata is unavailable, the list shows the Trial phase and leaves the corresponding Run details blank.
