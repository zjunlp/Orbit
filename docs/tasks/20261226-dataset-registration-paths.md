# Show the downloaded file in dataset registration instructions
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Use the same data path in the download instructions and the benchmark adapter.

## Changes
Point HealthBench at its main JSONL file and reuse its pinned digest. Explain the LongMemEval variant and file digest without a second pull. Quote shell paths in a single substitution pass, including LegalBench copy instructions.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI and daemon | working tree | passed | Generated six plans with Unicode, spaces, quotes and literal template characters in the path. Read synthetic question files through the Python SDK with fixture digests, copied a synthetic LegalBench TSV and confirmed no Runs were created. |
| Path comparison | working tree | passed | 16 independent cases matched resource paths and the main file digest. 31 tests passed. |

## Next / open issues
Official datasets and graders were not run in these checks.
