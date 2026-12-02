# Share GPUs by declared memory demand

A card with existing memory use can still run an experiment when its remaining memory is enough.
Declare the expected peak per card to use shared scheduling:

```sh
orbit run --image YOUR_LOCAL_IMAGE --gpus 1 --gpu-reserve 8 --cpus 2 --mem 8 -- python evaluate.py
orbit run --image YOUR_LOCAL_IMAGE --gpus 2 --gpu-reserve 8 --gpu-mem 24 -- python distributed.py
orbit resources
```

`--gpu-reserve` is in GiB per card; two GPUs reserve that amount on each distinct card. Estimate
weights, activations, temporary buffers and CUDA context use, with room above measured peaks.
`--gpu-mem` remains a minimum physical card-size filter. With no reservation a request remains
exclusive, including older saved requests and leases. Shared requests cannot use a card held by
an exclusive lease; exclusive requests cannot use a card held by a shared lease.

The allocator filters by physical capacity, model and pinning, then checks live memory use and
active reservations. It keeps at least 1 GiB or 5% of the card as headroom. A lease's unobserved
startup reservation remains charged; attributable usage is not charged twice. Usage exceeding a
reservation is charged at its measured value. Unknown process owners remain conservatively charged.
Fitting shared requests prefer the tightest remaining capacity to reduce fragmentation; all roles
still receive their required distinct cards together.

Reservations affect scheduling, not the CUDA allocator: the container can see its leased GPU and
there is no driver-enforced per-process memory cap or compute share. External usage may grow after
a probe. Configure application memory bounds where available. Orbit does not change MIG/MPS,
preempt existing processes or alter unrelated workloads.

In **Evolution → Environments → New environment → Resources and networking**, request GPUs and
choose **Share available GPU memory**. Set **Peak GPU memory per card (GiB)**. Draft refresh and
recoverable creation retain the same reservation; [**Reuse setup**](run-setup-reuse.md) includes it together with service GPU requests. Idle warm environments
keep their reservation until confirmed cleanup releases their lease.

**Resources → GPUs → Use remaining GPU memory** explains exclusive and shared requests and
offers copyable CLI preflight, benchmark resource-file and RunSpec examples. The examples use one
GPU with an 8 GiB per-card reservation; replace these estimates for the actual workload. Copying
does not start or edit a Run. The CLI example uses `--check`, and older worker reports explicitly
identify missing shared-scheduling support.

**Resources** distinguishes cards free for exclusive requests from cards with remaining shared
capacity. Each card lists every holder, its reservation, measured occupancy, schedulable memory
and headroom. **Reserved ahead** is the portion of shared reservations not yet visible in each
holder's observed use. For example, a 24 GiB card with 8 GiB measured use and 8 GiB reserved across
holders using 6 GiB has another 2 GiB reserved ahead, plus headroom. The measured allocation is not
subtracted a second time. Unknown readings remain unknown. Values remain a recent measurement,
not a promise that all future allocations fit.
**Refresh resources** requests the latest report. While it is loading, the button shows
**Refreshing…** and the page keeps the last report and queue visible. Concurrent scheduler and
API reads share an in-progress hardware probe; the short completed-report cache remains two seconds.
Each response still uses current leases and startup counts to calculate scheduling capacity.
When eligibility checks take time, queued requests use the latest known report and worker state
before allocation, refreshing expired measurements through the same shared probe. Startup slots
released during these checks can serve the next fitting request in the same scheduling pass.
If a refresh fails, the page keeps the last report with its timestamp and a visible warning;
**Retry resources** retries without losing the current view. An initial read failure also provides
a retry action. A failed probe does not renew the previous measurement’s age.

Benchmark resource files accept `gpuReservationGB` in defaults and task overrides:

```json
{"version":1,"default":{"gpus":1,"gpuReservationGB":8},"tasks":{}}
```

Manifest/native Run specs use `resources.gpuReservationGB`. A service's independent GPU role can
also declare `gpuReservationGB`. For `gpusOf`, every consumer of a shared owner must declare its
additional per-card reservation; Orbit sums these into the owner's lease. This does not add GPUs.
New shared budgets participate in frozen evaluation conditions; historical exclusive condition
shapes are preserved. Performance comparisons should retain their allocation conditions.

An older worker without the sharing capability cannot accept shared requests. Missing or invalid
memory telemetry prevents shared placement. Reservations coordinate runs within the existing
single-daemon ledger; independently managed external work is observed through its actual memory
use. This is not a cross-user reservation service.

After experiments, use `orbit show <run>` for the total GPU peak and the busiest-card peak.
The sampler sums a Run's processes on each card, then records the largest card separately from
its multi-card total. Services are included. These are sampled peaks, so retain room for short
spikes and different inputs.

For benchmark jobs, use `orbit bench usage <job>...` or open **Evaluations → a job → Resource usage**.
The Web view loads on demand, supports task search and paging, preserves loaded measurements when
a refresh fails, shows when those measurements were loaded, and offers the exact CLI sizing command. `--suggest` prints a resource-file
fragment; neither interface applies changes. Review the recommendation before editing the file
and creating another evaluation.

GPU advice uses the busiest-card peak plus 20% margin, rounded up to an existing memory step.
It raises an already declared shared reservation or physical card-size minimum when needed;
it never enables sharing or lowers a reservation from quiet samples. Per-card evidence coverage
is shown explicitly. Historical multi-card totals remain unknown per card; they are not divided
by the card count. Whole-Run measurements that include GPU services are displayed but do not produce
main-role GPU advice because per-role peaks are unavailable. Host RAM OOM evidence does not prove
a CUDA memory shortage.

Coverage uses all included finished solve attempts as the denominator, including retries with
no readings. RAM, CPU and per-card GPU counts are separate: a first RAM/GPU reading can be valid
before a CPU interval exists. Unknown CPU rates or unobserved peaks stay unknown, not zero.
Older servers without coverage fields display unknown counts. Historical Run peaks remain
usable where their resource is known, without inventing missing sampling counts. Confirmed OOM
and timeout evidence remains useful even if no resource measurement was collected.
Run details, Trial execution summaries and `orbit show` use the same evidence rule: unmeasured
RAM/CPU/GPU readings are unknown, while a valid zero remains zero. The main-container request
is separate from whole-Run usage, which includes service containers. New usage events and OOM
diagnostics also retain missing readings; previously saved event text is not rewritten.

RAM reductions require at least two distinct successful Runs, with positive RAM reading counts and
RAM peaks for every included attempt. Historical Runs without a RAM count retain the conservative
requirement of a positive CPU interval count. Failed, cancelled, lost or unmeasured attempts keep the
existing request; CLI/Web notes explain the withheld reduction. Execution success is independent
of the evaluation score. OOM/high-peak increases remain available, and suggestions never edit
the resource file themselves.

## Waiting for larger experiments

Small requests can use available capacity while larger ones wait. After a request has waited
five minutes, Orbit protects its required capacity on one eligible node if it could fit after
current Orbit leases finish and are cleaned up. Later requests can still use other nodes, other
cards, or enough remaining capacity to coexist with the protected request. The same protection
applies to CPU, RAM and exclusive devices, including multi-role requests. If a protection and an
active lease name the same physical device, it counts once, so other device paths remain usable.
Unknown device identities remain conservatively reserved.

**Resources → Queue** shows **Capacity protected** with the node name. A request delayed by this
protection links to the waiting experiment. Queue entries show the main container and every service
separately, including an independent service's GPU request or an additional budget for its shared
owner. These are declared requirements; GPU assignment and combined reservations are decided by
the daemon. Services without explicit CPU/RAM values use the existing one-CPU/one-GB reservation
defaults; these are reservations, not measured use. Queue reasons and active lease fields remain
readable on narrow screens without horizontal scrolling. Unavailable Run details are identified explicitly.

`orbit resources` and `orbit show <run>` also include
the scheduling reason. A protection is a scheduling decision, not a container or active lease;
cancellation removes it and daemon restart derives it from the retained queue. Existing leases
remain held until cleanup is confirmed.

Set `ORBIT_QUEUE_GRACE_SEC` in the daemon's environment to change the waiting period; use `0`
for immediate protection. Apply it when starting or restarting the daemon. Invalid or negative
values use the five-minute default. The period counts from submission, and explicit higher
priority still takes precedence. Orbit does not predict when running jobs or cleanup will finish.
Unattributed GPU use remains external, and unknown capacity is not assumed to become free.
CPU/RAM recovery estimates retain external and unknown use, crediting only measured Run usage;
actual admission always checks current resources. See [CPU admission](cpu-scheduling.md). Independent daemons and unrelated external submissions are outside this queue policy.

**Resources → Devices** shows **Shared access** for available KVM, DRI and TUN capabilities,
with present node counts and every current user. Existing users do not consume these shared
capabilities. A missing or inaccessible shared device shows **Unavailable** and its probe details;
non-shared devices retain free counts and exclusive markings. `orbit resources` uses the same
distinction. Device status, users and details stack on narrow screens; long names and paths wrap.

## Reviewing service GPU use

GPU process rows show the owning Run and container name. Services and benchmark child containers
belong to the Run identified by `orbit.parent`; main containers use `orbit.run`. Their measured
memory is counted within the parent's reservation on that card, including independent service roles
and consumers sharing another role's GPUs. This avoids charging both a service reservation and
its measured usage as unrelated external memory. Unknown ownership stays conservatively charged.

The existing container lookup refreshes every five seconds, so a newly started service may briefly
remain unattributed. CLI `orbit resources` retains both the Run ID and container name; Web process
rows link to the parent Run. Cancellation keeps the reservation until child cleanup is confirmed.

## Reviewing a busy queue or multiple workers

Use **Find a waiting run** to search by name, ID, group or waiting reason, ignoring case and outer
whitespace. Ten entries are displayed per page. Primary queue position badges retain the original
positions after filtering; search and paging only change the view. The current search/page are in
the Resources URL and survive reloads. When tasks leave, the page moves to a valid remaining page.
Changing nodes clears that queue search and page. Delayed or failed Run-detail reads do not reset
a saved filtered page; incomplete search results are identified, with **Retry run details** using
the existing synchronized Run list.

Worker cards show both GPUs free for exclusive use and measured shared-memory room. The largest
per-card capacity is shown separately from the number of cards; memory from several cards is not
added into a fictional larger card. Partial measurement coverage, old reports without shared
scheduling support and missing reports remain explicit. Offline values are labelled as the last
report, not current availability. Open a worker using its button or the labelled node selector;
both support keyboard use.

A remote Run reported as starting may still be queued or preparing its container. The worker view
labels those Runs **starting or queued**, and does not assign them a claimed worker queue position.
The worker's own total queue count remains available from its report.


## Partial or unavailable GPU measurements

A compute-process list may explain only part of the whole card's memory use. Orbit retains the
larger observed occupancy when deciding whether an exclusive request can start. An explicit shared
reservation can still run when the remaining measured capacity is sufficient.

If the driver reports unavailable or invalid memory use, new GPU placements wait for a valid report.
Resources and `orbit resources` show unknown memory rather than an idle card or an inferred external
owner. Existing leases remain held until normal cleanup; CPU-only work can continue. Queue capacity
protection does not assume an unreadable GPU will become available after current leases clear.


## Host RAM also remains reserved

The Resources page separates **System available**, **Reserved ahead** and **Schedulable RAM**.
System availability includes space an active Run may have reserved but not used yet. Orbit subtracts
that remaining budget on every scheduling pass, including work just dispatched to a worker.
`orbit resources` shows the same projection; preflight and waiting reasons use the same allocator.

Current known container anonymous memory reduces the remaining reservation, since it is already
part of host usage. Historical peaks and filesystem cache do not receive that credit. Missing
container readings, old worker reports and startup without a container keep the budget reserved.
The existing total-memory lease ceiling still applies. Process-backend host processes without a
separate container cgroup do not receive resident-memory credit; known child containers can.

Ending execution does not release its budget: cleanup must be confirmed first. The worker still
makes the final admission decision from its own resources. These reports are snapshots, not a
host-wide hard memory partition or coordination with other independent daemons.
