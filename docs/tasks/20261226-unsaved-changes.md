# Protect unsaved workbench edits
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep work on an evaluation or Run note intact when the user opens another page by accident.

## Changes

- Check links, programmatic navigation, back and forward before replacing a dirty editor.
  Store the history position only. Declining a traversal restores the original entry.
- Ask the browser to confirm a full unload only during unsaved work. Preserve the existing
  task-file and submission recovery flows. No new draft storage.
- Ignore search, automatically filled setups and restored values. Allow explicit submission
  to transfer control to request recovery.
- Return focus to the edited note before a deletion. If another window deletes the Run,
  keep the text available for copying until the user leaves. Distinguish pinned reports
  when deciding whether navigation will replace an editor.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Before changes | working tree | failed | In Chromium, editing a note or setup, opening Resources and returning lost the edit without a prompt. |
| Notes and Run reads | working tree | passed | Chromium with synthetic API replies. Refusing a link, back or forward preserved the draft and history length. Accepting discarded the draft without saving. |
| Evaluation setup | working tree | passed | Production Chromium with synthetic HTTP. Kept name, folder, model and task edits. Tested browser reload, compatible presets, restored values and a single submission. 32 focused tests passed. |
| File and sample plan recovery | working tree | passed | Nine task-file and six plan browser checks. Recoverable task files allowed refresh. Storage quota failure kept a warning. |
| Deletion and report links | working tree | passed | Production Chromium with synthetic HTTP and events. Ten note cases and 18 Run reading cases, plus two-window deletion and a delayed deletion reply after navigation. |

## Next / open issues

Browsers may suppress unload prompts. Unsaved edits do not survive a forced close.
