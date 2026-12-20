# Inspect a schedule

Use **Schedule** in Orbit Web to see which Runs held leases, what was waiting and how much
time each recorded stage took. The page displays a snapshot. Choose **Reload jobs**
to include later events from a running evaluation.

## Open and explore a snapshot

- On **Evaluations**, select one or more jobs and choose **Schedule**. A single evaluation
  also has a **Schedule** link.
- On **Schedule**, choose **Open example** to explore a synthetic workload, or **Open JSON**
  for a local v1 file up to 64 MiB. You can also drop one file on the page. Local files
  stay in this browser tab until reload. Use **Download** to save a copy of the snapshot.
- Drag across the chart to zoom into a time range. Click a stage to inspect its Run.
  Use **Fit run** to focus on the whole Run or click an individual stage for a closer look.
  **Jump** takes a date and time in the browser's local time zone. Files use Unix milliseconds.
- **Compact slots** fits more lanes on screen. **Expand slots** restores labels. Use the arrows to pan, **+** and **−** to zoom around the cursor, and **Fit** to restore the full range.
- **Limits** sets C and S for this view and subsequent downloads. The scheduler is unaffected.
  When both limits are known, **Longest at S below C** jumps to the longest continuous interval
  across the full snapshot with queued work, launches at or above S and occupancy below C.
- Under **Runs at cursor**, choose **Queued** to find the longest waits or **Occupied** to
  see what held leases at that instant. Switch to **All** before searching across the whole
  snapshot by task, Run, Trial, job or chain.

### Reading the lanes and queue

Each slot in the viewer is a lane that holds at most one lease at a time. Orbit assigns
every new lease to the lowest free lane. Lane numbers are for display and carry no worker, GPU or container identity.
A blank interval is free **among the included Runs**. An unknown interval occupies a lane.
Queue time starts at Run submission and ends at lease acquisition, cancellation or the snapshot
cutoff. A queued Run has no lane yet.

**Cleanup** covers the interval from execution end through confirmed lease release. It can
include collection, bookkeeping and waiting for confirmation. A Run can finish execution
and still hold its lease. Use the release event to measure when the slot becomes available.

Counts and durations come from interval boundaries. The average number of occupied lanes is
the sum of lease time inside the visible window divided by its duration. Two optional
reference limits help identify intervals worth inspecting.

| Condition over the visible window | Time counted |
| --- | --- |
| Queue nonempty and occupancy at least `capacity` (C) | Time at or above C with queued work |
| Queue nonempty, occupancy below C and simultaneous launches at least `maxStarting` (S) | Time at or above S with spare capacity |

Launches include `image`, `prepare` and `start`. These tests measure overlapping conditions.
To identify a cause, check whether queued work could run and what the scheduler recorded
with `orbit bench timeline "$job" --json`. Other jobs, per-node limits or changing admission
limits can affect dispatch. Include all relevant jobs and supply C and S only when they
describe the same resource pool and interval.

## Export from Orbit

Supply one to 256 distinct evaluation job IDs. The CLI writes JSON to standard output by
default, so redirection saves the file on the CLI machine. The title and limits are optional
annotations. Orbit leaves the daemon's scheduling settings unchanged.

```sh
orbit bench trace "$job_a" "$job_b" --title "Two jobs" --capacity 2 --max-starting 1 > trace.json
```

For the read-only HTTP query, send an authenticated `POST /api/v1/bench/schedule-trace`
with `Content-Type: application/json` and a body such as

```json
{"jobIds":["job-a","job-b"],"title":"Two jobs","capacity":2,"maxStarting":1}
```

The response is a v1 trace object. The endpoint reads the current daemon's records.
Missing jobs return 404. Invalid requests, excessive counts or inconsistent timestamps
return 400. Export fewer jobs if the result is too large. Review job and task identifiers,
node names and labels before sharing a snapshot.

Orbit exports one entry per recorded Run in the selected job groups. A batch can carry
multiple Trial IDs. The task name appears only when there is a single distinct task. The
window starts at the earliest job creation or Run submission. It ends at the latest job end,
lease release or pre-lease cancellation, extending to export time for an open job, queue
entry or lease. The minimum window is one millisecond.

The exporter uses lease records and falls back to events for older Runs. It divides startup
where image readiness and container launch events exist. It can separate a verifier that
uses the same lease when its boundaries were recorded. A runner with internal grading can
have a single combined execution interval. A process backend exposes process-level timing.
The exporter does not infer model calls, tool use or resource samples. To add such detail,
use independently timed spans and series as shown below. See [Resource sampling](sampling.md)
for measurements and their scope.

## File format · orbit.schedule v1

Save a single UTF-8 JSON object. This synthetic example has one second of queue time for
`r1`, two seconds of startup while `r2` waits, and one second of cleanup. The gap between
model and tool calls occupies the lease with unknown activity.

```json
{
  "format": "orbit.schedule",
  "version": 1,
  "title": "Two submissions",
  "startMs": 1700000000000,
  "endMs": 1700000010000,
  "capacity": 2,
  "maxStarting": 1,
  "runs": [
    {
      "id": "r1",
      "phase": "solve",
      "submittedMs": 1700000000000,
      "leasedMs": 1700000001000,
      "releasedMs": 1700000010000,
      "spans": [
        {"kind":"start",   "startMs":1700000001000, "endMs":1700000003000},
        {"kind":"model",   "startMs":1700000003000, "endMs":1700000007000},
        {"kind":"tool",    "startMs":1700000008000, "endMs":1700000009000},
        {"kind":"cleanup", "startMs":1700000009000, "endMs":1700000010000}
      ]
    },
    {
      "id": "r2",
      "phase": "verify",
      "submittedMs": 1700000000000,
      "cancelledMs": 1700000003000,
      "spans": []
    }
  ],
  "series": [
    {
      "name": "GPU utilization",
      "unit": "%",
      "maxGapMs": 2500,
      "points": [[1700000003000, 71], [1700000005000, 83], [1700000009000, 16]]
    }
  ]
}
```

### Rules for producers

- Require `format`, `version`, `title`, `startMs`, `endMs` and `runs`. The window has positive
  duration. All timestamps are integers from 0 through 8,640,000,000,000,000 inclusive,
  within the window including its endpoints. Intervals include the start and exclude the end.
  Optional `capacity` and `maxStarting` are each integers from 1 to 100,000. Observed occupancy
  may exceed the reference limit.
- Each Run requires a unique string `id`, a `phase` of `solve`, `verify` or `run`, a
  `submittedMs` and a `spans` array. Optional string metadata fields are `jobId`, `task`,
  `chain`, `batch`, `node` and `state`. Optional `trialIds` contains up to 100,000 distinct
  strings per Run. Each attempt gets its own Run ID.
- Order timestamps as `submittedMs ≤ leasedMs ≤ releasedMs`. Without a release the lease
  remains open at the cutoff. Without a lease, omit `releasedMs` and use `spans: []`.
  Add `cancelledMs ≥ submittedMs` only if that unleased Run ended. Otherwise it remains queued.
- Each span requires `kind`, `startMs` and `endMs`, with an optional string `label`. Spans
  have positive duration and appear in chronological order inside their lease. They may
  touch or leave gaps. Split a broad execution span when adding finer detail to avoid overlap.
  Kinds are `image`, `prepare`, `start`, `solve`, `verify`, `model`, `tool`, `finish`,
  `cleanup`, `run` and `unknown`. A timed model call can include transport, queueing and
  inference. Separating those costs requires additional evidence.
- Optional `series` entries require a unique `name`, a string `unit` and `points`. Each point
  is a pair `[timeMs, finiteNumber]` in strictly increasing time order. Use an empty unit
  for a dimensionless count. Omit missing observations. The cursor uses the latest reading
  at or before its time. Set the optional positive integer `maxGapMs` to hide readings
  older than that many milliseconds. Keep clocks synchronized across hosts.
- Omit absent fields. The validator rejects extra keys and nulls. Text is limited to
  512 UTF-16 code units without control characters and must contain non-whitespace text
  except for the empty unit. Arrays may be empty. Limits per file are 100,000 Runs,
  1,000,000 total spans, 64 series and 1,000,000 total points.

TypeScript producers can call `validateScheduleTrace(value)` from
`@zjunlp/orbit/schedule-trace`. It returns the checked object or throws an error identifying
the failing location. The same checks apply to daemon exports and Web imports.
