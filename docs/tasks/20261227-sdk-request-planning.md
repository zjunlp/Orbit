# Validate SDK request IDs before saving a ticket
branch: fix/orbit-continuity · status: completed · updated: 2026-12-27

## Goal
Keep a UUID rejected by the CLI from consuming a new evaluation checkpoint.

## Changes
- Pass the normalized request ID to local CLI planning for new tickets and when verifying a retained ticket.
- Keep request identity separate from the payload digest. Count only actual submissions in SDK retry tests.
- Check the UTF-8 length of the body the SDK will replay after CLI defaults have been applied.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Invalid UUID variant | before | failed | Python accepted the ID and saved a ticket. The CLI rejected the write and the checkpoint could not be reused. |
| Size boundary | working tree | passed | Real CLI planning and simulated submission responses. ASCII and multibyte bodies of 1 MiB were replayable. An extra byte caused rejection before a ticket was saved. |
| SDK regression tests | working tree | passed | A simulated CLI rejection leaves no ticket. The corrected request uses the same checkpoint. |
| Local CLI planning | working tree | passed | Checked invalid IDs, normalized uppercase input, generated UUIDs and digest stability. No daemon submission. |
| SDK, CLI and real CPU Docker | working tree | passed | Two invalid IDs created no ticket or daemon. A corrected ID completed the tutorial in that checkpoint. Resume after restart returned the pinned report and a repeat call left one Job. |

## Next / open issues
Previously saved tickets retain their original request identity.
