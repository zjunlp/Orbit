# Reliable Run logs and output previews
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep Run evidence accurate across remote sync, interrupted reads, file changes and long logs.

## Changes
- Refresh the output listing when record sync completes. A link outside a capped listing can open its containing directory while retaining the file selection and report revision.
- Cancel superseded reads and isolate each preview by Run, path, size and modification time. Failed text and image previews can retry. Native downloads stay in the workspace.
- Enforce text preview limits in bytes while decoding streamed UTF-8. Reject incomplete transfers with a known length. Show very wide tables as text when padding would exceed 25,000 cells.
- Preserve final log updates across slow polls, mark stale Overview tails and resolve line links against retained line numbers. Show when a linked line has already left the preview.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Regression cases | before fixes | failed | A completed sync missed the last listing. A failed changed file hid the error. A 7-byte sample passed a 6-byte limit. Line 100,500 was unreachable in a 102,000-line log. |
| Web typecheck, focused Biome and Vitest | working tree | passed | 51 tests across five files, including split UTF-8, oversized and short streams, capped listings and ragged tables. |
| Chromium `artifacts`, `log-recovery`, `remote-records`, `log-memory`, `run-reads` | working tree | passed | 39 checks with isolated Vite and synthetic HTTP and event fixtures. Real filesystem listing and loopback download verified a UTF-8 filename and contents. Covered late replies, retry, line links, 72 MiB of continued output and narrow screens. |
| Live remote worker | working tree | not_run | These checks use isolated records and simulated worker failures. |

## Next / open issues
When an initial log exceeds 48 MiB, line numbers remain relative to the loaded tail. A full download is needed for earlier output.
