# Preserve manual copy and selection when clipboard access fails
branch: fix/orbit-continuity · status: completed · updated: 2026-12-27

## Goal
Let users recover exact storage paths and diagnostic text on browsers that block automatic copying.

## Changes
- Offer the complete data disk warning next to the affected disk. Select paths, commands and checks in a read-only dialog on copy failure.
- Respect focus changes while waiting for permission. Distinguish permission and browser support problems in other copy controls.
- Leave the current selection and active control alone on the public home and guide if the reader moved while permission was pending.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium with synthetic replies | working tree | passed | Checked keyboard selection, Escape, focus return, delayed failures, older daemons and narrow layouts. Command downloads still work with the clipboard denied. |
| Chromium with an isolated daemon | working tree | passed | Read long storage paths and rechecked missing and replaced disks. |
| Public site with held clipboard promises | pre-fix fixture | failed | In both documents the fallback replaced a newly selected command and displayed a stale prompt after Tab. |
| Delayed clipboard rejection | working tree | passed | Selection, keyboard navigation and normal manual copy passed on the home and guide in Chrome. |

## Next / open issues
The manual dialog is scoped to the storage panel.
