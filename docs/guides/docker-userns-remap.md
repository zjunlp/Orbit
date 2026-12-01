# Docker namespace and output permissions

`orbit doctor` and **Settings → System checks** report Docker `userns-remap` and rootless mode.
`orbit run --check` reports the same configuration warning for an eligible local Docker node,
identified by name. A run pinned to another worker is not checked against the primary's Docker
configuration; run `orbit doctor` on that execution node.

These checks read Docker metadata. They do not launch containers, test a particular output mount,
change ACLs or modify Docker configuration. An unreadable configuration remains **not checked**.
A normal mode report does not prove write access either.

## Confirm output writes before a long experiment

Namespace mapping can make `$ORBIT_OUTPUT` or `$ORBIT_METRICS` unwritable. A Run may start normally
and then fail with `PermissionError: [Errno 13]`. Use a small ordinary Run to test both paths, keeping
the experiment's image and user configuration. For an image containing Python:

```bash
orbit run --image python:3.12-slim --no-project --gpus 0 --cpus 1 --mem 0.25 \
  --no-network --timeout 1 --wait -- python3 -c '
import os, json
from pathlib import Path
(Path(os.environ["ORBIT_OUTPUT"]) / "write-check.txt").write_text("ok\n")
Path(os.environ["ORBIT_METRICS"]).write_text(json.dumps({"step": 0, "write_check": 1}) + "\n")
print("OUTPUT_WRITE_OK")
'
```

Use the experiment's `--node` when selecting a worker. This creates a normal recorded Run, subject
to Orbit admission, timeout and cleanup. A successful Run with the marker, artifact and metric is
write evidence for that configuration. The separate `--smoke` option can also run a write command
before an experiment; it uses the same resource/user settings as that experiment.

## Match the actual container user

Orbit normally passes the daemon's numeric UID/GID to Docker. `--root` keeps the image's default
user; an image may declare a non-root `USER`. `--command-user` can change the command's identity.

In Docker's usual `userns-remap` mapping, container UID `n` maps to subordinate base plus `n`.
Rootless Docker instead maps container UID 0 to the Docker daemon owner's host UID; positive UIDs
use a different offset. Thus granting access only to the subordinate base does not generally fix an
ordinary Orbit Run. Inspect the effective command identity and UID/GID mappings on its execution
host; do not infer them from an unrelated `/etc/subuid` entry or from the submitting user's account.
See Docker's [user namespace guide](https://docs.docker.com/engine/security/userns-remap/) and
[rootless UID/GID mapping](https://docs.docker.com/engine/security/rootless/uid-gid-mapping/).

An administrator can configure access for the actual mapped user to the required output mounts,
including ACL inheritance where appropriate. Scope changes to the intended Run data, and repeat
the write check after restarting Orbit: private-state permission tightening can affect ACL masks.
Automatic UID/ACL adaptation is not implemented. The namespace warning remains after a manually
configured write check succeeds because it reports configuration, not a cached permission verdict.
