# Local storage and backups

The npm, pip and uv launchers use the same Orbit home. Switching installers, updating the CLI
or uninstalling a package leaves local experiments in place. On a new installation the daemon
keeps its state in `~/.orbit` and groups larger files under `~/.orbit/data`.

## Before the first launch

Inspect paths from the shell that will start Orbit. These commands work offline and create no
directories. The JSON output lists the managed locations even when they do not exist yet.

```bash
orbit config
orbit config data
orbit config --json
```

To use another disk, choose a **dedicated** directory before running `orbit doctor`, `orbit web` or
any command that starts the daemon. For example, on a writable volume mounted at `/mnt/work`:

```bash
orbit config data "/mnt/work/$USER/orbit"
orbit config data
orbit doctor
```

The setting is saved in `config.json` under your home. A relative CLI argument is resolved from
the current directory. Use **Settings → Local storage** in the workbench to check the running
daemon's actual directory and free space. The CLI shows what a new daemon would use in this shell.
A running daemon keeps its current location until it stops.

## What to keep

| Location | Contents | When created |
| --- | --- | --- |
| `<home>/orbit.db` and SQLite sidecars | Run and evaluation history, state and evidence references | First daemon start |
| `<home>/*.json` | Configuration, sampling, private profiles and registrations. `daemon.json` contains a live access token | As needed, including sampling defaults at first start |
| `<home>/daemon.log`, locks and `tmp/` | Background daemon output, process ownership and short-lived private inputs | On use |
| `<data>/runs/` | Per-Run files, logs, snapshots, agent homes and outputs | First Run |
| `<data>/bench/` | Trial staging, frozen task lists and preparation plans | When an evaluation or preparation needs files |
| `<data>/datasets/` and `bench-resources/` | Default destinations for dataset pulls and benchmark preparation | On download or preparation |
| `<data>/agent-versions/` and `cache/bundles/` | Installed Agent releases and code received by a worker | On install or transfer |

The data root exists at daemon start for disk checks. Only the features you use create their
subdirectories. A dataset added by path stays at its original location. Docker images, installer
caches and explicitly chosen download or export directories remain separate. Remote SSH workers
also cache their uploaded runtime on the worker under `~/.cache/orbit/worker`.

## Existing installations

`ORBIT_HOME` changes the entire state location. Use an absolute path for consistency between
shells. Pointing it at an empty directory opens a separate history. Avoid sharing a home between
users or running two homes against the same data.

Orbit resolves the data root in the following order.

1. `ORBIT_DATA` in the daemon's environment, which must be an absolute path.
2. The directory saved by `orbit config data <dir>`.
3. An existing flat installation with managed data directly under `<home>`, shown as `legacy`.
4. `<home>/data` for a new installation.

Upgrades leave the flat layout in place. If both locations contain managed directories, Orbit
asks you to choose one explicitly. Verify the location of known Run IDs before choosing.
Keep using any previously configured environment variables across upgrades. A changed directory
setting **does not move files or rewrite stored absolute paths**. For a disk change on an active
installation, preserve the original absolute paths with a mount at the original location.

## Back up and restore

1. Let active work and cleanup finish. Check `orbit ps` and the workbench. Stopping the daemon
   alone can leave running processes and containers alive.
2. Record the paths from `orbit config --json` and Settings. Stop the daemon with
   `orbit daemon --stop` and wait for `daemon.json` and the daemon lock to disappear. Avoid
   commands that would auto-start it while copying.
3. Back up the entire home, including SQLite sidecars and any migration backups, plus any
   separate data root and external resources required for replay. Preserve private permissions.
   Protect the backup as sensitive data. Never commit or share a home, tokens or raw logs.
4. Restore with the daemon stopped, using the original absolute paths. Check `orbit config`,
   then `orbit doctor` and a known Run's artifacts before resuming work.

For a portable review copy, use `orbit export <folder> <destination>` outside both roots.
Review the exported files for sensitive content. For space management, use `orbit folders` and
the workbench to review retained runs. Manually removing directories can leave records pointing
at missing evidence.
