# Keep failed SDK preparation from accumulating files
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid leaving incomplete tickets, empty recovery directories and duplicate editable bundles
when local evaluation setup fails before submission.

## Changes
- Publish a new ticket from a fully written private file with a no-overwrite hard link.
  Existing receipts keep atomic replacement. Verify temporary file ownership before removal
  and remove only the original empty evaluation directory after a failed prepare.
- If the filesystem refuses hard links, exclusively create the ticket in the private directory
  already opened by `prepare()`. Flush and sync before returning. On failure only unlink the
  partial file if its open descriptor still matches that name.
- Open existing checkpoint directories without creating them on resume or ticket submission.
- Validate task selection before taking an editable bundle snapshot. On a failed check or
  binding, remove the captured entries only if their identities and change times still match.
  Keep successful snapshots and their binding receipts for replay.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Offline SDK and CLI plan | Before fix | failed | Three file size failures left three partial tickets. Three missing resume paths created three empty directories. |
| Repeated bundle check | Before fix | failed | Four rejections retained four copies of a synthetic 256 KiB file. |
| Same cases and descriptor exhaustion | Working tree | passed | Real file size and descriptor limits confined to child processes. No failed tickets or unchanged bundle copies remained. A fresh ticket succeeded after restoring the file size limit. |
| Filesystem without hard links | Working tree | passed | Injected unsupported link errors and applied a real 128-byte process limit to the fallback write. No partial ticket remained and a retry succeeded. Covered concurrent creation, an exchanged file, failed sync and an unrelated I/O error. |
| Python 3.11 offline regression | Working tree | passed | 160 tests across the SDK, HarnessGrad, scheduling and FlashRSI feedback. Included concurrent preparation, swapped files, replay and command doubles. Retried outside the sandbox after it blocked asyncio thread wakeups. |
| Live framework evaluations | Working tree | not_run | Used isolated local files and explicit test doubles. |

## Next / open issues
An unexpected change during setup can leave files for manual inspection. Existing tickets and
snapshots are never swept. On filesystems without hard links the initial ticket can be visible
during writing. Wait for `prepare()` to return before using it.
