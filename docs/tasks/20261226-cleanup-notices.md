# Review files and images left after removing records
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Let people review what remains on disk after a Run deletion, Job deletion or retry merge.
Keep late replies from closing a newer dialog or changing the current page.

## Changes
- Show each partial cleanup result until dismissed. Offer a copy button and selectable
  text when clipboard access fails. Keep pending notices in memory across workbench navigation.
- Let people review and copy all Run IDs before bulk deletion, including filtered selections.
  On short screens, scroll the filters out of the way to reach the selection actions.
- Ignore a second click on Done from the same double click. Enter and Escape stay immediate.
- Use native modal focus for moves and deletions. Explain that a pending request continues
  after closing. Leave later folder edits, selections and navigation intact.
- Remove obsolete Runs from the workbench after an applied merge, even without live events.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Delayed move and cleanup | before fix | failed | An old move closed a newer folder editor. A partial deletion only flashed the item count. |
| Bulk review and queued results | before fix | failed | Only 20 of 2,001 IDs were visible before deletion. Double-clicking Done discarded two cleanup lists. |
| Three Chromium suites | working tree | passed | Synthetic HTTP. Run and Job deletion, retry preview and apply, delayed replies, folder errors, keyboard focus, narrow screens and clipboard fallback. |
| Bulk review and queued results | working tree | passed | Synthetic HTTP in Chromium. All 2,001 IDs matched the request, including 2,000 outside the filter. Keyboard review worked at 320×320. Reverse-order replies survived a double click. |
| Built Web with isolated daemon | working tree | passed | An owned read-only Run directory was removed. A read-only parent kept its mode and left an empty child directory. The dialog listed that directory without saving it in browser storage. |

## Next / open issues
Reloading the page clears the list. The [storage guide](../guides/local-data.md#when-a-deletion-leaves-files-behind)
describes how to keep a copy. No automatic removal is attempted after the initial cleanup.
