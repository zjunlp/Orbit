# Local storage and backups

This guide follows the source checkout. For v0.3.0 packages, follow the
[installation guide](https://zjunlp.github.io/Orbit/guide/?lang=en#install-data) before choosing a disk.

With the same account and settings, npm, pip and uv use the same Orbit home. On a fresh
source build the daemon keeps its state in `~/.orbit` and groups larger files under
`~/.orbit/data`. The v0.3.0 release defaults to `~/.orbit` for both.

## Before the first launch

Inspect paths from the shell that will start Orbit. These commands work offline and create no
Orbit directories. A path can appear here before it exists.
If your shell sets `HOME` to an empty or relative path, choose an absolute `ORBIT_HOME`
before starting Orbit. This keeps the default state out of the current project.

```bash
command -v orbit && orbit --version && orbit config
orbit config data
```

The CLI can read settings from a read-only home. Starting a daemon and changing settings
require write access for locks and state files. Startup can restore owner-only access
(`0600`) on managed files you own, including a database restored read-only.
Resetting `orbit config max-docker-runs unlimited` on a fresh installation creates no home.
Saving the same settings again keeps an existing private configuration file intact.

The release and a source build can report the same version. If `orbit config --help` lists
`--json`, use `orbit config --json` for the saved setting and a list of managed directories.

To use another disk, verify that it is mounted and writable. Choose a **dedicated** directory
before starting the daemon. On the v0.3.0 release, [create the home first](https://zjunlp.github.io/Orbit/guide/?lang=en#install-data)
if it is missing. Otherwise that release can create the data directory but fail to save the setting.
On current builds the CLI checks write access to the chosen directory or its nearest existing
parent before creating the Orbit home.

This Bash example prompts for an absolute path. If `ORBIT_DATA` is already set, it only shows
the selected paths because the variable takes precedence.

```bash
if [ -n "${ORBIT_DATA:-}" ]; then
  orbit config
elif read -r -p 'Absolute path for Orbit data: ' orbit_dir && [[ "$orbit_dir" == /* ]]; then
  orbit config data "$orbit_dir" && orbit config data
else
  printf '%s\n' 'No change. Enter an absolute path.' >&2
fi
```

Confirm the printed data path before starting Orbit. If you rely on `ORBIT_DATA`, keep it
set for every daemon start. The following check starts the daemon if needed.

```bash
orbit doctor
```

`orbit config data <dir>` saves the setting in `config.json` under your Orbit home. The CLI resolves
relative paths from the current directory. `orbit config data "~/Orbit data"` expands the leading `~/`
under your user home. Use `./~/` for a directory literally named `~`.
If a path such as `~/link/../data` leads to different parent directories depending on whether
the shell follows the link first, supply the target directory directly. Orbit rejects ambiguous
paths in new `config data` selections and `ORBIT_DATA`. Existing saved settings keep their
previous meaning.
`orbit config data` prints the current setting. An explicit empty path such as `orbit config data ""`
or `orbit data add images ""` is rejected. Pass `.` to select the current directory deliberately.
The same rule applies to `orbit pull --to`, `orbit bench prepare --directory`, resource
paths passed to `--reuse`, folder or trajectory export destinations, and local files saved
with `bench export-config --output` or `artifact --output`.
It also applies to local inputs such as `orbit submit "~/spec.json" --plan`,
`bench run --tasks-file`, an inline `bundle=~/skills`, and the host side of `run --mount`.
Orbit leaves paths inside JSON or YAML, container targets and command arguments unchanged.

Use a new filename for `orbit artifact <id> <path> --output <file>`. Orbit writes to a private
temporary file in the same directory. The destination appears only after the download finishes.
[Experiment exports](experiment-config.md#export-an-experiment-config) can replace an existing
regular file after the new content is written. Both commands need read, write and search
access to the parent directory.
Creating a new destination requires hard-link support. Use stdout to stream to another filesystem.
After a power loss or a forced kill, an unfinished `.orbit-*.tmp` file may remain in that directory.
Stop the command that was writing the destination before inspecting it. To list only candidates
older than an hour, run `find <parent> -maxdepth 1 -type f -name '.orbit-*.tmp' -mmin +60 -print`.
Remove a candidate only after confirming that no Orbit command is active and that its destination
file is already complete. Do not remove temporary files from an active download or export.

If `ORBIT_DATA` selects a different directory, saving a setting leaves the new path uncreated.
Unset the variable before starting the daemon to use the saved setting. When an existing
database is present, the daemon checks it before creating the new directory.
If the directory is missing, startup checks the nearest existing parent for write access
before creating or upgrading the database. You can still inspect your settings offline.
In `orbit config --json`, `configuredData` shows the saved directory
or `null`, and `data` shows the path selected for the next start.

Use **Settings → Local storage** in the workbench to check the running daemon's directories,
path source and free space. **Recheck storage** reads both disks without probing Docker, Agents
or GPUs. The authenticated `GET /api/v1/storage` endpoint returns these checks even when the
original disk is unavailable. The CLI shows what a new daemon would use in this shell.
If **Local storage** and **System checks** disagree about a disk, choose **Recheck both**
to update both reports. This also runs the other system checks.
Use the copy button beside a disk warning to save its details. If clipboard access is blocked,
the workbench selects the text for manual copying. Press Escape to return to the button.

If the disk becomes read-only, you can still browse readable history. Orbit checks the
destination for new Run and evaluation records before creating their directories. Restore
write access to the original directory, then use **Recheck storage** before submitting again.
If you moved a disk that already holds records, see [Existing installations](#existing-installations)
before changing the saved path.

When you save a directory, the CLI asks the running daemon whether a Run, evaluation or active
lease requires a particular data root. It accepts an alias for the same physical directory and
rejects a different root without changing your settings. With a stopped or older daemon, the
database check happens at startup. Saving a path never moves files or changes the active daemon.

The default `<home>/data` must be a real directory. To select a symbolic link as a data root,
set it explicitly with `ORBIT_DATA` or `orbit config data <dir>` and keep both the link and
its target under your ownership. Orbit checks the bound directory before tightening permissions
on its own folders. It leaves the external root's mode unchanged. Keep `runs`, `bench` and the
managed cache directories themselves as real directories.

For independent histories, choose separate homes and data roots. Keep the database, its backups,
configuration, daemon files and `<home>/tmp` out of the path you choose for bulk data. Orbit
rejects locations that would turn those state files into directories. Keep new storage outside
existing `runs/` and `bench/` trees, which Orbit cleans up when their records are deleted.
An existing flat layout can still use the home itself as the data root.

## Keep local state out of project snapshots

Choose a home and data directory outside any project you submit. A project snapshot covers
the entire Git working tree, even when the command starts in a subdirectory. Orbit checks
the resolved paths of both storage directories. It rejects a snapshot that would include
local state or the first Run log. Use `--check` to detect this before submitting.

If you keep state in a dedicated directory inside a project, ignore the whole directory
in Git, for example `/.orbit-local/` at the repository root. Check the index and the
current commit as well. A file staged for deletion can still appear in a patch. If state
was tracked, use a separate location for Orbit and review the repository history before
sharing the project.

The daemon builds `code.diff` from the files it copied. Avoid editing the project during
submission because files are copied in batches. The workbench shows a bounded text preview.
For byte-exact patch data use the file in the Run directory. Look for an
`orbit: diff incomplete` marker at the end if Git failed or the patch exceeded 256 MiB.
In that case use the saved workspace to inspect the captured files.

The temporary Git index and new Git objects share the Run's data disk. Allow room for
these alongside the workspace during submission. Orbit removes the staging directory
when capture finishes or reports an error. A forced exit can leave a partial Run with
a `.orbit-snapshot-*` directory beside its workspace. Preserve it with the Run until you
can check the submission and back up any files you need.

When using a project snapshot, include the main Dockerfile in the Git file selection.
Orbit records the file's resolved path relative to the repository and uses its containing
directory in the snapshot as the build context, including on a worker. If the recipe is
ignored, in an excluded submodule or linked outside the project, choose a recipe included
in the snapshot or explicitly supply a dedicated external build directory. Use
`--no-snapshot` only when you want the local project mounted read-only without a copy.
For a Run saved before Orbit recorded the resolved recipe, a moved or retargeted
external link can make the original source ambiguous. Resubmit it with the intended file.

Docker keeps images separately from Orbit's data directory. Orbit can reuse an
`orbit-local/` build when the recipe, file contents, permissions, link targets and
build network setting match. A fresh copy or timestamp change alone does not force
a rebuild. For contexts with a Docker ignore file, a Git directory at the root or an
incomplete input check, Orbit runs the build and lets Docker apply its own cache.
External build contexts and service recipes remain live inputs. Pin base images by
digest if your evaluation depends on their exact contents.

Orbit pulls an image when Docker confirms it is missing. If the check times out or Docker
returns an error, check the daemon connection and retry. Creating a container and starting
its command are separate steps. After a restart, a container still in Docker's `created`
state has no exit result. Orbit reports the interrupted Run as lost or cancelled and cleans
up its container. Use `orbit reconcile` to check for resources that appeared after cleanup.

Orbit asks Docker to remove anonymous volumes with their container. Named service volumes
are checked before use and cleaned up separately. If a Run reports a volume ownership
conflict, check which instance owns that volume. Leave it in place and submit a new Run
to get a new volume name. Orbit never needs a system-wide Docker prune.

Concurrent Runs on one daemon can share a matching build. A waiting Run's log names
the Run with the Docker output. Cancelling a waiter leaves the other Runs alone.
If you cancel the Run providing the files, Orbit retains its workspace and lease until
the build finishes or everyone cancels. The last cancellation stops the Docker CLI.

## When a deletion leaves files behind

When you confirm an evaluation deletion in the workbench or type the Job ID in the CLI,
Orbit checks the list of Runs again, including earlier attempts and rescoring. If the
list changed, refresh the evaluation and review the new total before confirming again.
The CLI option `--yes` skips that review and targets the whole Job at deletion time.

Deleting a Run or evaluation removes the records from the database before Orbit removes
the corresponding files and checkpoint images. Merging retries can also remove old Runs
and source evaluations. Orbit checks which evaluations use each Run during preview and again
when applying the merge. If the database write fails, the merge rolls back and the files stay
in place. Closing a progress dialog after submitting a request lets it continue.

Orbit holds each existing directory open until cleanup to distinguish it from a replacement
with the same name. On Linux it can temporarily restore owner access to a read-only directory
you own inside the selected records. It leaves file modes alone. When it detects a nested
mount or cannot verify the directory, it stops that removal and reports the remaining path.
If the daemon reports too many open files before committing, the selection
remains intact. Retry with fewer standalone Runs. For a large evaluation that must be deleted
as a unit, check the daemon's open file limit and available descriptors before retrying.

If cleanup is incomplete, the workbench lists the remaining paths and image tags.
Choose **Copy list** before dismissing the dialog or reloading the page. If clipboard access
is unavailable, copy the selected text manually. Orbit keeps this list in memory only.
The CLI prints the same items, also available as `leftovers` in JSON output.

Check the mounted disk, ownership and permissions at each path. A directory or image tag
may now refer to something else. Verify what each item contains and whether it is still in use
before removing it. Repeating the deletion cannot restore the deleted records.

## If startup fails

- If `orbit --version` reports an incomplete installation, check `command -v orbit` first.
  Repair that installation with its original installer and the intended release. For a source
  checkout, rebuild after updating the code and package metadata together. Keep the original
  home and data directories intact. If a damaged Python runtime persists after reinstalling,
  bypass the installer cache for that operation (`uv tool install --reinstall --no-cache`
  or `python -m pip install --force-reinstall --no-cache-dir`, followed by the pinned
  `zjunlp-orbit==VERSION` or the verified wheel path). Check `orbit --version` and
  `orbit config` before starting the daemon.
- Follow the startup hint printed by the CLI. Check `<home>/daemon.log` for details.
  The background daemon checks its private log on startup and every five minutes.
  Above 8 MiB it keeps roughly the latest 1 MiB. Save older diagnostics before a restart
  if you need them. Repeated HTTP server errors share a stack trace in the log, with up
  to 64 distinct errors logged per minute. Clients still receive each error response.
- If the daemon exited without releasing its state, check write access to the original
  `ORBIT_HOME` and restore the disk mount. Once the old process has exited, start Orbit
  again with the same home. Orbit can reclaim its stale lock. Leave the database,
  `orbit.db-wal` and `orbit.db-shm` together so SQLite can recover committed changes.
  CLI commands waiting on a live lock do not need temporary files for each retry.
  When reclaiming a lock, Orbit removes its staging name only if both names still
  identify the same private file and match the previous owner's record.
  For a foreground diagnostic, run
  `orbit daemon` in a terminal. The default port is 7717, with fallback to an available local
  port. Use `ORBIT_PORT=0` for automatic selection or choose a specific port from 1 to 65535.
- `orbit --version`, `orbit daemon --help` and `orbit daemon --stop` remain available if the next
  startup configuration is invalid. Correct the original file, then check `orbit config --json`.
  A linked `config.json` is read-only through the CLI. Edit the target at its source.
- Keep `config.json`, `sampling.json` and local registries in UTF-8. If Orbit reports invalid
  encoding, preserve the file privately and restore a known good copy or repair it using the
  original encoding. Replacing unreadable bytes can silently change a directory name. Check
  the paths before restarting, including any file selected with `ORBIT_SAMPLING_FILE`.
- If Orbit reports a linked database or SQLite sidecar, stop the daemon and preserve the files
  together. Use a dedicated directory with regular database files owned by your account.
- If an upgrade is still in progress, leave the files in place. Large databases take longer
  to copy and check. The CLI that started the upgrade waits up to two minutes. If it times
  out, the daemon can still finish. Check `daemon.log` and retry the original command later.
  If the data disk or a managed directory changes during the upgrade, Orbit checks again
  before committing. Restore the original mounts before retrying. A verified backup can
  remain even after the database transaction rolls back.
- If `orbit.db` is missing or empty while `orbit.db-wal`, `orbit.db-shm` or
  `orbit.db-journal` remains, Orbit stops before creating a new history. An empty SQLite
  file can be several KiB. Older installations may keep the first committed schema in
  the WAL, which Orbit checks before treating the database as empty. With the daemon stopped,
  preserve the surviving files together and [restore a matching backup](#back-up-and-restore).
  Never combine another database with these files.
- If only a migration backup, Run log, output or evaluation directory survives, check the
  original home and data mounts. Orbit refuses to create a new database alongside recognized
  records. Restore the matching home. For an independent history, select a new home and a
  separate data directory. Empty directories and unrelated files alone are allowed.
- If Orbit cannot replace a **migration backup**, stop the daemon and close any database
  viewers. Move the named file in `orbit.db.backups/` **and** its matching `-wal`, `-shm`
  and `-journal` files, if present, to a separate private directory. Leave the main
  `orbit.db` and its files in place. Check permissions and free space before retrying.
- Do not copy a live home to start a second instance. A copied endpoint may refer to a different
  daemon. Follow the backup steps below and wait for the original daemon to shut down.
- If startup reports that the database uses another directory, compare the path in the error
  with `orbit config`. Check the mount, restore the original `ORBIT_DATA` value or saved setting,
  then restart. If a managed directory is missing, restore the data from backup. Creating
  empty directories cannot recover files.

## If a registration file is unreadable

Run `orbit doctor` to identify a damaged profile, notification, Agent, node, dataset,
benchmark or policy file. Back up the original privately. Check ownership and restore a
regular file with mode `0600` and no other links. If the file came from a newer Orbit
release, use a compatible version before editing it. A missing file means an empty list,
so deleting a registration file can hide every entry it contained.

Run `orbit doctor` again after repair. Restart the daemon to reconnect notification bots.
Do not paste private file contents into issue reports.

## When new work waits for space

Open **Settings → Local storage** or run `orbit doctor`. Check both disks, even if the
output disk has plenty of space.

- The state disk holds the database. Orbit needs at least 256 MiB available to the daemon
  account and free inodes on filesystems that report inode counts. If it cannot confirm space,
  new submissions fail and dispatch pauses. Previously accepted request IDs remain available.
  Pending evaluation steps retry once space returns.
- The data disk holds execution files. Below 5 GB free, `orbit doctor` reports a failed
  `orbit data` check. A disk that has run out of inodes cannot create new files even when
  many GB are free. Check `df -i` on that disk. New local Runs wait in the queue in either
  case. Reclaim space and use **Recheck storage** to refresh the readings. You do not need
  to resubmit queued Runs.

If the data root, `runs/` or `bench/` is replaced while Orbit is running, restore the original
directory before retrying. Orbit checks directory identity in memory. New dispatch pauses when
the Run tree changes, and pending evaluations can resume once their files are available again.
These checks cannot protect a process already writing to a disk while it is disconnected.
Wait for active work and cleanup before moving a disk.

Use `orbit folders` to review measured Run files, including subfolders. Orbit measures local
Runs after cleanup and refreshes the count after a trajectory import or rebuild. For remote
Runs, only the primary's local files count, once record synchronization finishes. Missing
measurements contribute zero until a scan succeeds. Orbit retries them on restart.

Folder totals exclude shared caches, datasets, Docker images and the SQLite database.
Free space on the affected filesystem without deleting live SQLite files, then run
`orbit doctor` again. These checks do not reserve space.

## What to keep

| Location | Contents | When created |
| --- | --- | --- |
| `<home>/orbit.db` and SQLite sidecars | Run and evaluation history, state and evidence references | First daemon start |
| `<home>/orbit.db.backups/vN.sqlite` | Verified snapshot of the database at schema version N | Before an upgrade of an existing database |
| `<home>/*.json` | Configuration, sampling, private profiles and registrations. `daemon.json` contains a live access token | As needed, including sampling defaults at first start |
| `<home>/daemon.log`, locks and `tmp/` | Background daemon output, process ownership and short-lived private inputs | On use |
| `<data>/runs/` | Per-Run logs, snapshots, agent homes, private process plans and outputs | First Run |
| `<data>/bench/` | Trial staging and frozen task lists | First evaluation |
| `<data>/datasets/` and `bench-resources/` | Default destinations for dataset pulls and benchmark preparation | On download or preparation |
| `<data>/agent-versions/` and `cache/bundles/` | Installed Agent releases and code received by a worker | On install or transfer |
| `<data>/cache/manifest-tasks/` | Reusable task lists keyed by image and listing command | After a successful listing with a resolved image |

The data root exists at daemon start for disk checks. Only the features you use create their
subdirectories. A dataset added by path stays at its original location. Docker images, installer
caches and explicitly chosen download or export directories remain separate. Remote SSH workers
also cache their uploaded runtime on the worker under `~/.cache/orbit/worker`. If a worker
reports a cache path conflict, inspect that path on the worker before reconnecting. It
must be a regular file or absent. Orbit leaves conflicting links and directories intact.

An ordinary queued Run reserves its own directory and an owner-only `log.txt` (mode `0600`),
plus any required snapshot or private plan. Reading metrics or listing artifacts while
waiting creates no output files.
Orbit prepares `orbit/output/` and `orbit/metrics.jsonl` before leasing resources or dispatching
to a worker. Restoring a checkpoint can supply these files earlier. If a Run waits with
`Run output unavailable`, check permissions and free space. If the Run directory or log moved,
restore the original directory and file to their previous paths. A new empty log will not
match the reservation. Orbit keeps these identities in memory until the daemon restarts.
Scheduling retries automatically. Cancelling a Run that never started or acquired a lease
works even when Docker is offline.

Only manifests that list tasks with a command need a cache. The daemon keeps it on the
selected data disk. A missing or invalid entry triggers the listing command again.
Manifests with inline tasks create no cache. These listings do not determine which data
root Orbit opens. If an external data disk has a shared `cache/` directory, Orbit can
still list tasks without caching them. Older `orbit-manifest-tasks-<uid>/` directories
in system temporary storage are left untouched. Frozen task lists for submitted
evaluations stay under `<data>/bench/`.

During evaluation, Orbit can prepare a candidate source copy or an Agent bundle with
benchmark tools. If the Run cannot be saved, Orbit removes the copy for that attempt
before retrying. The adapter's inputs and the original source stay in place. A successful
submission keeps the prepared files for the Trial, including while it waits in the queue.
While any Trial is open, its Job needs a directory under `<data>/bench/` for restart
checks. Rescoring recreates a missing Job directory before reopening Trials. When the
last Trial finishes, the daemon removes the empty Job directory if it created it in
this session. Directories containing frozen task lists or other files stay in place.

Dataset pulls, benchmark preparation and Agent installs keep their private instructions in
`<data>/runs/<id>/process-plan.json`, outside the container mount. These operations do not
create a separate `bench/` directory. Deleting a Run removes its plan. Downloaded datasets,
prepared resources and installed Agents remain available. Older `bench/pull-*.json` and
`bench/preparation-*.json` plans stay readable and are left in place.

When checking a host Codex version, Orbit points `CODEX_HOME` at a private temporary
directory for that command. Checking availability from the workbench or `orbit doctor`
leaves the existing login directory alone. A normal shutdown waits for these temporary
directories to be removed. If the check fails, verify access to your system temporary directory.

Each Agent install gets a temporary npm cache. A normal completion or cancellation removes
it. An abrupt shutdown can leave an incomplete installation directory. Orbit leaves unknown
directories untouched. Use `orbit agent versions <name>` to see verified releases.

## Existing installations

`ORBIT_HOME` changes the entire state location. A relative value resolves from the current
working directory, so changing projects can switch histories. Use an absolute path such as
`export ORBIT_HOME="$HOME/.orbit"`. Orbit rejects an unexpanded `~/` in
this variable to avoid switching databases. If an older setup used a literal `~` directory,
use its full path to keep that history. Pointing at an empty directory opens a separate history.

Orbit checks `ORBIT_HOME`, or `HOME` when it supplies the default, before reading or writing
state. A path such as `/work/link/../history` is ambiguous when the link points to a directory
under a different parent. Older versions removed `link/..` first. To reconnect to that history,
confirm the location of the existing `orbit.db` and set `ORBIT_HOME` to its directory
explicitly, including when stopping an older daemon.

Avoid sharing a home between users or running two homes against the same data.
Keep both roots outside existing `runs/`,
`bench/` and `agent-versions/` subtrees. Deleting a Run, Job or Agent release can remove an
entire subdirectory there.

Orbit resolves the data root in the following order.

1. `ORBIT_DATA` in the daemon's environment, which must be an absolute path.
2. The directory saved by `orbit config data <dir>`.
3. An existing flat installation with managed data directly under `<home>`, shown as `legacy`.
4. `<home>/data` for a new installation.

Upgrades leave the flat layout in place. Even an empty `runs/`, `bench/`, `datasets/`,
`bench-resources/`, `agent-versions/` or `cache/bundles/` directly under `<home>` can select
`legacy`. The manifest listing cache alone does not. If both layouts contain managed
directories and no data path is configured, `orbit config` and daemon startup both report
the conflict. Locate your known Run IDs under each `runs/` directory before choosing the
correct parent with `ORBIT_DATA` or `orbit config data <path>`.
Keep using any previously configured environment variables across upgrades. A changed directory
setting **does not move files or rewrite stored absolute paths**.

Keep the original `ORBIT_HOME` path and any links in place during an upgrade, especially while
leases are active. Older daemons used that spelling to label Docker resources. New installations
use the resolved directory. Changing a home symlink while the daemon runs leaves that daemon
on its original directory. To reach it, point `ORBIT_HOME` at its original physical path.

If the state directory itself disappears or is replaced, an existing connection reports the
problem under **Settings → Local storage**. New work pauses and the daemon refuses to use
registrations from the replacement. Restore the original directory at the same path, then
select **Recheck storage**. A new empty directory or a copy cannot restore the running
daemon's connection to its files. Avoid starting a second daemon while the original is active.

If a copy of the database reports active leases from another
home, return to the original instance and let cleanup finish before making a fresh backup.

The daemon records the resolved data directory in SQLite. An empty history can change disks.
With retained Runs or evaluations, startup refuses to open a different data directory. Before
migration or recovery, Orbit checks for at least one matching local Run directory when local
Runs exist. If all Runs were dispatched to workers, at least one matching mirror directory
must exist on the primary. Orbit also checks every evaluation directory with unfinished trials.
Older databases (schema v2–v16) could have an open evaluation without a Job directory.
During upgrade, Orbit can reserve an empty directory under the original `bench/` if the Job
has no frozen task file, the linked Runs still have directories and the saved requests
do not refer to staging. Before the first Run this requires the old layout inside `ORBIT_HOME`.
Orbit checks the directory again before committing the upgrade. These checks cannot verify
every file. If startup still fails, check the original mount and backup before creating any directories.
For a disk change, stop Orbit and preserve the original absolute paths with a mount at the
original location.

## Switch installers or uninstall

In the original shell, activate the original Python environment if you used pip. Check
`command -v orbit && orbit config` before following the [shutdown and backup steps](#back-up-and-restore).
Keep both roots outside the package directory and any disposable virtual environment.

Use the [uninstall command for your installer](https://zjunlp.github.io/Orbit/guide/?lang=en#install-uninstall).
Removing the CLI leaves records, credentials and artifacts in those roots. It also leaves
Docker images, external datasets and any SDK installed in a separate Python environment.
If `command -v orbit` still finds a CLI, check its path before changing another installation.
After reinstalling, verify the original paths and mounts with `orbit config` before running
`orbit doctor`.

## Back up and restore

An automatic migration backup covers only the SQLite database. It includes committed WAL
changes and excludes Run files, credentials and configuration. A retry can replace the
snapshot for the same source version. Orbit verifies the new copy before replacing the old
one, then removes recognized temporary copies left by an interrupted upgrade of that version.
Upgrading across several schema versions in one start creates one snapshot at the original
version. For example, upgrading from v18 directly to v20 creates `v18.sqlite`. A database
already on v19 gets `v19.sqlite` when it upgrades. These numbers refer to the SQLite schema.
Older Orbit builds refuse to open a newer schema. Keep the original backup if you need to
return to a previous build.
For a full backup, keep the home and data files together as described below.

1. Record the paths from `orbit config` in the original startup environment and check the mounts.
   If the daemon is running, compare with Settings on a source build. Wait for work and
   cleanup before stopping the daemon.
   Stopping it alone can leave processes and containers alive.
   Use `orbit bench wait JOB_ID` for an evaluation or confirm `cleanup done` in `orbit show RUN_ID`
   for a standalone Run. The default `orbit ps` view omits finished Runs still holding resources.
2. Run `orbit daemon --stop`. Wait for the old process to exit. The v0.3.0 command only sends
   a signal. Current source builds wait for the daemon lock to be released. If the command times
   out or cannot confirm the instance, check the daemon log before continuing. Avoid commands
   that auto-start the daemon while copying.
3. Check the **physical directories** as well as the printed paths. An archive of a symbolic
   link can contain only the link. On Linux with GNU `realpath`, run this for an existing
   installation. It prints the home first and the data root second. Without `realpath -e`,
   run `pwd -P` inside each directory.

   ```bash
   orbit_data=$(orbit config data) &&
   realpath -e -- "${ORBIT_HOME:-$HOME/.orbit}" "$orbit_data"
   ```

   If a directory is missing, check the mount and environment before proceeding. Back up the
   entire home, including `orbit.db-wal` and `orbit.db-shm` when present and any migration
   backups. Copying only `orbit.db` can leave a readable history missing recent changes.
   Include any separate data root, external resources needed for replay and the target
   of a linked `config.json`.
   Verify that the archive contains the database and, for local Runs, a known Run's files.
   Preserve private permissions and record how to restore the selected links.
   Protect the backup as sensitive data. Never commit or share a home, tokens or raw logs.
4. Restore with the daemon stopped, using the original absolute paths. Check `orbit config`,
   then `orbit doctor` and a known Run's artifacts before resuming work.

For a review copy, use `orbit export <folder> <destination>` outside both roots. Choose a new
or empty destination. A folder includes its subfolders. The empty folder name `""` selects
**all** Jobs and Runs, including unfiled records.
The copy uses the folder names recorded when the export started. Moving a Job within the
selected tree during export keeps its original folder in the copy, along with its Runs.
Orbit skips records removed, replaced or moved out of scope before their turn.

Check `index.json` and the `skipped` list before relying on the copy. Completed Runs appear
under `runs/<id>/` after copying succeeds. Job and Trial records are under `jobs/<id>.json`.
Live Runs and Runs awaiting cleanup are skipped. Ordinary remote outputs stay on the worker.
Retry with a fresh directory after cleanup or after restoring missing files.
Review all files for sensitive content before sharing. An export includes workspace snapshots,
logs, configuration and outputs. It can contain symbolic links and private data.
For space management, use `orbit folders` and
the workbench to review retained runs. Manually removing directories can leave records pointing
at missing evidence.
