# Preserve checkpoint ownership through capture and restart
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Publish only complete checkpoints and leave unrelated files alone on failure.

## Changes

- Use the existing exclusive directory reservation for a checkpoint. Check the Run and
  checkpoint directories between asynchronous copies, image creation and publication.
- Keep files after the SQLite commit. Roll back unpublished files and images. Record
  image removal failures and retain a committed checkpoint after listener failures.
- Reject redirected checkpoint trees before queuing a resume. Wait for an in-progress
  checkpoint on a normal daemon stop.
- Require an unused image tag for capture. Check the recorded image ID before removing
  a checkpoint. Report a reassigned tag as a leftover.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Replacement fixtures | before changes | failed | Six of eight cases failed with Docker doubles. Existing directories could be removed, and a replaced checkpoint could be accepted. |
| Image tags and nested directories | before changes | failed | Existing image tags were overwritten or removed. Three replaced directories were published as ready. Used Docker doubles. |
| Checkpoints, inspection, measurement and cleanup | working tree | passed | 95 tests with temporary files, SQLite and explicit Docker doubles. Covered pre-existing files, replacement, malformed restore paths, publication rollback and failing listeners. |
| Local daemon and Docker | working tree | passed | Eight CPU cases. A reassigned tag survived Run deletion. Shutdown waited for publication. After restart, the saved file was restored, the note survived and the original lease was released. |

## Next / open issues

Forced process termination can leave files to inspect. Never infer a complete checkpoint from a directory alone.
