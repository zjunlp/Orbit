# Check a running installation before saving its next data directory
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Avoid saving a setting that would strand an existing history on restart. Diagnose both disks
without running device and Agent probes on each refresh.

## Changes

- The authenticated storage endpoint returns active paths, their source, any required physical
  data root and a separate reading for each disk. It shares its thresholds with doctor.
- Check the live binding on `orbit config data <dir>`. Keep read-only config inspection
  offline, allow equivalent aliases and keep the startup guard for offline changes.
- Refresh the state and data disks from Settings without another full doctor or resource
  scan, with a fallback for daemons that predate the endpoint.
- Carry available inode counts through resource readings where supported. Pause new leases
  on an exhausted filesystem and resume after recovery.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI, live SQLite and a manual Run | before fix | failed | A different data directory was saved even while an active daemon had a retained history. |
| Storage, export, history and HTTP | working tree | passed | 138 tests across nine suites. Real local HTTP, CLI subprocesses, storage aliases, mount swaps, environment overrides and SQLite. Resource probes and execution were simulated where required. |
| Disk diagnostics | before fix | failed | A synthetic output disk with 512 GiB free but no free inodes still reported ready. |
| Admission, recovery and storage | working tree | passed | 235 checks across ten suites, including synthetic inode exhaustion, recovery, unsupported counts, explicit HTTP failures and an older UI response. |
| Web | working tree | passed | 32 checks and 13 Chromium scenarios. The production build connected to a disposable local daemon. Simulated missing and replaced mounts with directories, then restored them. Rechecking did not call doctor or probe all resources. |
| Disk display | working tree | passed | 20 focused tests and 37 Chromium scenarios with synthetic reports for unknown capacity, exhausted inodes and a full disk. No host filesystem was filled. |

## Next / open issues

See [local storage and backups](../guides/local-data.md). The database guard remains authoritative
at startup. A live check cannot reserve the selected path for a later restart.
