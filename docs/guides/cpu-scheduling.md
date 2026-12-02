# CPU scheduling and warm environments

`orbit resources` and **Web → Resources** show CPU budgets separately from measured use:

- **Reserved CPUs** stay assigned until cleanup is confirmed, including while a warm environment is idle.
- **Measured within budgets** is recent CPU use attributable to active Runs, capped at their budgets. It avoids counting the same work in both host use and reservations.
- **Outside or unattributed** includes other workloads and use that cannot yet be attributed. A small noise allowance remains: 5% of cores, at least one core.
- **Schedulable CPUs** is the nonnegative remainder after budgets and outside/unattributed use. Admission also checks GPU, RAM, devices and startup limits.

For example, on an 80-core node with 48 cores busy and an idle warm environment reserving 32,
the noise allowance is four cores. The schedulable amount is `80 − 32 − (48 − 4) = 4` cores.
An eight-core request waits. Keeping the environment open for a minute does not increase that capacity.
If its recent measured use instead accounts for 32 of the busy cores, 36 cores are schedulable.

CPU sampling normally occurs every five seconds. New containers/processes need two readings;
restarts rebuild the baseline. Missing, reset or expired counters do not establish idle usage.
Samples older than 15 seconds and intervals longer than 15 seconds are excluded from admission;
resource reports have a two-second cache. Historical peaks and means never serve as current usage.
The host CPU meter falls gradually, so a workload finishing can leave a brief conservative wait.

Older workers may not report this projection. The UI and CLI say capacity was not reported;
the primary retains budgets without assuming that old leases are busy. Update the execution worker
for measured attribution. A partial measurement can still leave unmeasured use unattributed.

An idle warm environment keeps its reservation so its next serial step can run within the same
budget. Close it when finished to release resources after cleanup. This admission change neither
shrinks running budgets nor preempts workloads; outside usage can still change after a probe.

The implementation reads Linux's existing cumulative counters rather than adding a scheduler or
sampling service. [Kernel cgroup v2 documentation](https://docs.kernel.org/admin-guide/cgroup-v2.html#cpu-interface-files)
describes `cpu.stat` accounting for a group and its descendants; nested groups must not be added twice.
