# Bound Run event reads across the API, workbench and sample export
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep lifecycle events easy to find in Runs with months of resource samples.

## Changes
Keep the existing incremental endpoint. A bounded request fixes an upper sequence and returns a cursor. The review view adds totals and recent lifecycle events. Schema 19 indexes those events separately. The CLI validates each page before emitting the buffered export. The workbench reads 50 events at a time.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| API, client, state and UI tests | working tree | passed | 258 tests, including the legacy response and malformed cursors. |
| Loopback API and Chromium | working tree | passed | With 129,600 synthetic samples, the first review response was 11,522 bytes. The old full response was 30,761,749 bytes. A 320 px viewport could reach the last page. |
| Built CLI | working tree | passed | Three exports matched all 21,279,964 expected bytes. Median peak process memory was 153 MiB. |

## Next / open issues
The CLI keeps the formatted bytes until the final page so a failed read cannot emit partial JSON.
