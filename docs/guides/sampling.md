# Resource sampling

Check that `orbit config --help` lists `sampling` and `orbit --help` lists `samples`.
If either is missing, use `orbit resources` for a current snapshot. The history and
configuration steps below need a CLI and daemon that support sampling.

Run `orbit config sampling` to see the file path and validate the settings for the next daemon start.
On first start the daemon creates `$ORBIT_HOME/sampling.json` (normally
`~/.orbit/sampling.json`) if missing. It keeps existing edits. To share a configuration across
experiment homes, set `ORBIT_SAMPLING_FILE` to the absolute path of an existing regular JSON
file before starting each daemon. The [example](../../examples/sampling.json) contains the defaults.

```json
{
  "runSec": 10,
  "hostSec": 5,
  "gpuSec": 5,
  "historySec": 20
}
```

Edit the file on each execution node. After validation restart that daemon between experiments
with `orbit daemon --stop`, then `orbit resources` to start it with the new settings.
The CLI reads the file on disk. An already running daemon retains its startup settings.

| Field | Seconds | What is measured |
| --- | --- | --- |
| `runSec` | 1–14 | CPU cores, memory, disk I/O and GPU memory attributable to the Run. Start and stop also attempt a reading. |
| `hostSec` | positive integer | Host CPU utilization, used and available memory, disk I/O and Linux I/O pressure. |
| `gpuSec` | positive integer | Utilization and memory of local GPUs selected by `ORBIT_GPUS`, plus optional inference signals. |
| `historySec` | positive integer or 0 | Window duration. Zero disables history and its host and GPU polls. Run summaries and scheduling still operate. |

Each window writes one sample per active Run in a single transaction. For long, busy experiments on
slow storage a longer window (for example 60) keeps database writes rare; every Run still records a
final usage summary when it ends.

Missing fields use defaults. Unknown keys, invalid periods and malformed JSON fail at startup.
[CPU attribution](cpu-scheduling.md) needs two readings at most 15 seconds apart.
Leave room for scheduling delays when choosing `runSec`. Sampling periods do not set the dispatch,
adaptive admission or lifecycle event clocks.

## Read a Run

Replace `RUN_ID` with the ID of a run from `orbit ps --all`.

```sh
orbit samples RUN_ID &&
orbit show RUN_ID --json
```

`orbit samples` prints a JSON array from the existing Run events (`resource_sample`).
It reads through the last event present at the start of the request. Run the command again
to include later windows. If a page fails, the command exits before printing the array.
Run **Overview** shows the sample count. Use **View all events** to inspect the same records
in chronological order, 50 per page. `show` retains cumulative peaks and CPU
averages. For a benchmark evaluation, use its job ID with `orbit bench timeline JOB_ID --json`
to read stage durations independently of these samples.

- Windows carry Unix millisecond bounds `fromMs` and `toMs`. The node shares polling and
  window boundaries while at least one local Run is monitored. The first and last windows
  can be shorter. Graceful shutdown flushes partial windows. An abrupt exit can lose the open window.
- Each of `run`, `host` and `gpu` has `values` and per-field `samples`. Gauges are sample
  means. `firstSampleMs` and `lastSampleMs` mark the observation times. `readBytes` and `writeBytes` sum measured deltas when a reading arrives. A delta may span a window boundary.
  Missing readings are omitted. Empty windows produce no event. Very short Runs may have
  no usable CPU or I/O deltas. Concurrent Runs share host and GPU measurements. Do not sum them.
- The Run uses cgroup v2 and live process-group counters. Process exits and device changes
  between readings can leave some I/O unattributed. Host bytes count supported whole disks
  (sd, hd, NVMe and mmcblk), excluding partitions and stacked devices.
  Host `ioPct` is the Linux I/O pressure `some avg10` percentage.

## Optional inference gateway

Set `inferenceFile` to an absolute local path. If omitted, sampling uses
`ORBIT_ADAPTIVE_INFERENCE_FILE` when configured. The sampling file alone does not enable or
change adaptive admission. Have the gateway publish a fresh snapshot atomically, for example
with this shape, replacing the timestamp with the current Unix time in milliseconds.

```json
{"observedAtMs": 1797500000000, "waiting": 0, "latencyMs": 92, "running": 4, "kvCachePct": 21}
```

`running` and `kvCachePct` are optional. Missing, future or older-than-30-second snapshots
contribute no gateway readings. Remote vLLM requires a gateway exporter. Device utilization
always describes GPUs on the execution node.
