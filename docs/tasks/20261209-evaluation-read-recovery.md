# Retry transient evaluation report and artifact reads
branch: feat/rsi-execution-monitoring · status: completed · updated: 2026-12-09

## Goal
Keep a completed evaluation usable when retrieving its report or artifacts encounters a temporary transport failure.

## Changes
- Classify CLI transport timeouts, fetch failures and HTTP 408/429/5xx separately from definite rejections.
- Retry only explicit catalog, submission lookup, report and artifact reads, with three bounded attempts. Submission writes keep their existing identity lookup and conflict handling.
- Preserve report validity, cleanup barriers and retained Ticket checks; never turn a failed read into a new evaluation.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SDK regression | working tree | passed | 33 Python checks with explicit CLI doubles, including exhausted retries, conflicting error text, retained result identity and no repeated submission writes |
| Full verification | working tree | passed | `VITEST_MAX_WORKERS=1 PYTHONPATH=/tmp/orbit-rsi-python-deps pnpm verify`: 1,736 tests passed, 46 conditional skips; latest SDK regression also rerun separately |
| Real retained evaluation recovery | working tree | passed | Recovered report, artifact lists and trace from an existing completed Job with no new benchmark execution. A separate real loopback proxy reset one artifact connection: three artifact CLI calls recovered two real Run manifests, zero HTTP mutations, original score preserved; both development Runs confirmed cleanup and lease release |

## Next / open issues
Framework checkpoint-to-Ticket association remains separate and unsupported. Bounded read recovery does not fix an overloaded daemon or promise unlimited retries.
