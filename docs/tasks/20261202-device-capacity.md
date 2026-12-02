# Device capacity protection and shared availability
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Keep unrelated physical devices usable during queue capacity protection and show shared device availability consistently in CLI and Web.

## Changes
- Count known physical paths once across active leases and queue protections; retain unknown counts, cross-role path exclusion and class exclusivity.
- CLI and Web distinguish shared device presence from exclusive free capacity, retain visible users and expose missing-device details. The Web device table reuses the responsive lease layout with wrapped names/paths and status labels.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Reproduction | cd62d20 + tests | failed (expected) | Four failures: single/multiple-role device backfill and present/absent shared-device CLI reports; unknown-path safety already passed. Real scheduler/SQLite, explicit telemetry/launch doubles. |
| Targeted resource tests | working tree | passed | 98 tests, including later admission of the protected request after explicit lease-release fixtures. |
| Initial Chromium check | intermediate tree | failed | The new probe incorrectly expected End to scroll horizontally; visual review also showed poor narrow-table readability. Added stacked device rows and direct no-clipping checks. |
| Final Chromium | working tree | passed | 16 groups with synthetic API/device/GPU reports; shared/missing/exclusive device states, users, retained refresh failures and 320/390/900 px light/dark layouts. Reviewed narrow screenshots; no clipped cells or horizontal page overflow. |
| Real Docker/shared TUN | working tree | passed | `ORBIT_DEVICE_E2E=1`: two offline Python containers, each 1 CPU / 0.25 GB RAM, open the same real node concurrently; CLI keeps it shared; success, confirmed container removal and empty lease ledger. No interfaces or traffic created. |
| Full `pnpm verify` | working tree | passed | Format, lint, types, boundaries, 1948 tests passed / 54 conditional skips, CLI and Web builds. |
| Real exclusive-device backfill | working tree | not_run | No suitable physical exclusive device available; overlap/backfill evidence uses explicit telemetry/launch doubles. |

## Next / open issues
Real shared-node access does not establish VM, network-interface or physical serial-device workload behavior.
