# Task records

One record per feature, substantive fix or design change (template in [AGENTS.md §5](../../AGENTS.md)).
Records are historical: they describe the work and validation at the time and are not updated afterwards.
Current behavior is in [design](../design.md) and [status](../status.md). Older records may use retired terms
(C1–C7 categories, L0/L1/L2 tiers, fidelity levels); see design §7.7 for the current concepts. Section numbers
in records before 2026-12-11 refer to the pre-slimming design (§9.x); see Git history for that version.

- [20270102](20270102-unused-code.md) Remove unused workbench code and share Run initialization and token formatting
- [20261227](20261227-ux-friction.md) Remove redundant workbench state updates and improve recoverable request compatibility
- [20261227](20261227-web-retry-feedback.md) Prevent duplicate Web retries and show in-flight status
- [20261227](20261227-temp-file-guidance.md) Document safe cleanup of interrupted destination staging files

## Core platform: daemon, runs, resources, state

- [20270102](20270102-hook-status.md) Recover interrupted Docker status reads before dispatching a hook
- [20261229](20261229-legacy-job-staging.md) Upgrade open evaluations that never created staging
- [20261229](20261229-snapshot-modes.md) Record executable bits from the copied workspace
- [20261227](20261227-temporary-directories.md) Preserve restartable staging during rescore and release empty Job directories
- [20261227](20261227-run-resource-fields.md) Reject unknown resource fields in new Runs
- [20261227](20261227-local-path-inputs.md) Validate local paths before creating Orbit state
- [20261227](20261227-feedback-dispatch.md) Refresh scheduling eligibility after probes
- [20261227](20261227-cli-output-ownership.md) Protect local downloads and experiment exports
- [20261227](20261227-export-folder-snapshot.md) Keep folder names consistent throughout a review export
- [20261226](20261226-state-encoding.md) Preserve local settings when a record cannot be decoded
- [20261226](20261226-registration-startup.md) Avoid scanning unrelated completed Runs during registration recovery
- [20261226](20261226-dispatch-queue.md) Keep the daemon responsive while decoding the dispatch queue
- [20261226](20261226-offline-usage.md) Validate CLI arguments before starting the daemon
- [20261226](20261226-installation-errors.md) Report incomplete CLI installations before touching local state
- [20261226](20261226-daemon-diagnostics.md) Bound unattended daemon diagnostics
- [20261226](20261226-interrupted-lock.md) Recover interrupted lock publication and keep retries read-only
- [20261226](20261226-snapshot-scratch.md) Keep snapshot Git objects on the Run disk
- [20261226](20261226-database-recovery.md) Recognize an incomplete Orbit home before creating a database
- [20261226](20261226-migration-backups.md) Protect SQLite snapshots and recover interrupted upgrades
- [20261226](20261226-service-readiness.md) Wait for paused or restarting dependencies before executing a Run
- [20261226](20261226-legacy-containers.md) Protect another Run’s main container during service cleanup
- [20261226](20261226-state-permissions.md) Check state write access before submission and finish shutdown on read-only disks
- [20261226](20261226-queue-rejections.md) Skip repeated full reads of unchanged local queue rejections
- [20261226](20261226-release-install-checks.md) Verify npm, pip and uv from the same source snapshot
- [20261226](20261226-docker-ownership.md) Persist the Docker container ID before starting a Run
- [20261226](20261226-docker-volumes.md) Check service volume ownership and reclaim anonymous Docker volumes
- [20261226](20261226-event-pages.md) Bound Run event reads across the API, workbench and sample export
- [20261226](20261226-mirror-event-pages.md) Resume remote event synchronization from the last committed page
- [20261226](20261226-mirror-sizes.md) Include completed remote mirrors in local folder sizes
- [20261226](20261226-record-storage.md) Check the selected record disk before reading history or creating files
- [20261226](20261226-image-lookup.md) Distinguish missing Docker images from failed inspections
- [20261226](20261226-trajectory-sizes.md) Recount Run files after importing or rebuilding trajectories
- [20261226](20261226-owned-cleanup.md) Clear owned read-only record directories without changing file modes
- [20261226](20261226-input-review-bounds.md) Bound file reads by the reviewed input size
- [20261226](20261226-worker-tree.md) Preserve bundle permissions and discard read-only staging
- [20261226](20261226-concurrent-builds.md) Reuse concurrent builds and close unused Docker image commands
- [20261226](20261226-install-guide.md) Explain storage selection, linked backups and replacing an installation
- [20261226](20261226-build-cache.md) Resolve images once and reuse builds only with matching inputs
- [20261226](20261226-snapshot-recipe.md) Select the captured Dockerfile for both local and remote builds
- [20261226](20261226-shadowed-storage.md) Defer creation of a saved directory while another path is selected
- [20261226](20261226-private-write-ownership.md) Retain ownership of a private write through replacement and rollback
- [20261226](20261226-trajectory-media.md) Publish complete trajectory media and omit unused media directories
- [20261226](20261226-trajectory-export-storage.md) Preserve export destinations across storage changes
- [20261226](20261226-documented-commands.md) Separate previews, downloads and setup checks in copyable examples
- [20261226](20261226-preflight-path-kinds.md) Reject non-directory working paths and non-file build recipes before Run admission
- [20261226](20261226-snapshot-index.md) Isolate snapshot generation from Git index flags and repository hash formats
- [20261226](20261226-snapshot-capture.md) Generate patches from the captured workspace and exclude Orbit storage
- [20261226](20261226-sampling-write-errors.md) Summarize repeated sampling failures without skipping later writes
- [20261226](20261226-worker-cache.md) Avoid accumulating uploads at a conflicting SSH worker cache path
- [20261226](20261226-queue-log.md) Keep a queued Run on its original log across placement retries
- [20261226](20261226-record-removal.md) Preserve replaced record directories and yield during file cleanup
- [20261226](20261226-daemon-home.md) Keep automatic startup on the selected state directory
- [20261226](20261226-config-writes.md) Keep config writes on the locked home and prepare storage after a successful write
- [20261226](20261226-batch-deletion.md) Remove the leases of a Run batch in one database scan
- [20261226](20261226-prepared-writes.md) Reuse fixed SQLite statements during Run and Trial updates
- [20261226](20261226-queued-cancellation-lease.md) Look up the active lease of a queued Run during cancellation
- [20261226](20261226-observer-dispatch.md) Skip worker registry reads when all known nodes are observers
- [20261226](20261226-worker-admission.md) Match worker leases once per admission decision
- [20261226](20261226-unseen-workers.md) Skip repeated node registry reads before worker discovery
- [20261226](20261226-remote-leases.md) Read only active worker leases when evaluating the queue
- [20261226](20261226-data-alias-permissions.md) Check permissions through an explicitly selected data link
- [20261226](20261226-checkpoint-ownership.md) Keep checkpoint files and images tied to a committed capture
- [20261226](20261226-remote-reassignment.md) Ignore delayed worker replies after a Run has been reassigned
- [20261226](20261226-service-updates.md) Preserve user edits and cancellation while stopping services
- [20261226](20261226-package-layout.md) Keep version, worker and workbench inside the current installation
- [20261226](20261226-history-run-links.md) Reuse Trial Run links while moving Jobs and waiting on rescoring
- [20261226](20261226-timeline-trial-reads.md) Skip batch plans and review text when reading a timeline
- [20261226](20261226-timeline-last-trials.md) Compute the last two Trial release times in one pass
- [20261226](20261226-incremental-run-events.md) Read new Run events and keep lifecycle steps visible
- [20261226](20261226-timing-events.md) Read phase events without resource samples for timing views
- [20261226](20261226-schedule-group-selection.md) Read all selected Job groups together when exporting a schedule
- [20261226](20261226-config-export-reads.md) Skip unused Trial data when exporting experiment configurations
- [20261226](20261226-comparison-trial-reads.md) Read smaller Trial records for comparisons and configuration history
- [20261226](20261226-usage-records.md) Avoid holding every Trial in memory when reading resource usage
- [20261226](20261226-profile-timeline-memory.md) Build profiles as each Job timeline arrives
- [20261226](20261226-schedule-reads.md) Read relevant schedule evidence and label candidate profiles
- [20261226](20261226-sdk-path-startup.md) Load only the requested local CLI command
- [20261226](20261226-config-startup.md) Load only the configuration command for direct CLI reads
- [20261226](20261226-cli-version-startup.md) Read the installed version without loading all CLI commands
- [20261226](20261226-submission-lookup.md) Show a lookup command when an evaluation submission loses its reply
- [20261226](20261226-pair-task-counts.md) Identify the tasks used for each comparison difference
- [20261226](20261226-cli-evaluation-reasons.md) Show recorded evaluation failure categories while waiting and inspecting a Job
- [20261226](20261226-rescore-trial-id.md) Find Trial IDs for selective rescoring
- [20261226](20261226-targeted-rescore-reads.md) Read selected Trials when rescoring a few samples
- [20261226](20261226-cli-rescore-progress.md) Show pending results in the evaluation detail table
- [20261226](20261226-cli-wait-interruption.md) Show the Run ID and a way to continue after a wait loses its connection
- [20261226](20261226-sweep-interruption.md) Show how to inspect a sweep after a submission error
- [20261226](20261226-cli-confirmation-reads.md) Load only the detail needed to confirm Job removal
- [20261226](20261226-cli-wait-table.md) Trim the final response when waiting for an evaluation in a terminal
- [20261226](20261226-cli-job-table.md) Load less evidence when printing a Job in the terminal
- [20261226](20261226-cli-history-memory.md) Reduce memory use when listing all evaluations in the terminal
- [20261226](20261226-dataset-mount-reads.md) Reuse parsed dataset paths during scheduling
- [20261226](20261226-registration-owner.md) Find the Run behind an install or download
- [20261226](20261226-cli-install-recovery.md) Show how to resume an interrupted install or download
- [20261226](20261226-cli-accepted-runs.md) Show the first accepted Run while submitting a sweep or installing an Agent
- [20261226](20261226-concurrent-sweep-groups.md) Keep concurrent unnamed sweeps in separate groups
- [20261226](20261226-gpu-list-spaces.md) Accept spaces between GPU identifiers in Run and sweep commands
- [20261226](20261226-sweep-parameters.md) Append repeated sweep values and keep long parameters intact
- [20261226](20261226-local-cli-input.md) Parse local command inputs before starting the daemon
- [20261226](20261226-request-id-default.md) Preserve explicit evaluation request IDs
- [20261226](20261226-sdk-path.md) Resolve the Python evaluation SDK inside its own installation
- [20261226](20261226-terminal-cleanup-status.md) Show outstanding cleanup in Run listings
- [20261226](20261226-cancellation-feedback.md) Show pending cancellation in the CLI
- [20261226](20261226-queued-output.md) Prepare Run output at dispatch and cancel unstarted work without Docker
- [20261226](20261226-cli-explicit-inputs.md) Preserve explicit paths and Agent version choices
- [20261226](20261226-cli-file-inputs.md) Resolve local file inputs consistently across CLI commands
- [20261226](20261226-cli-numbers.md) Reject numeric CLI input that would silently change a submission
- [20261226](20261226-folder-display.md) Keep folder paths and totals consistent across the CLI and Web
- [20261226](20261226-job-confirmation.md) Count shared Runs once in the Job removal prompt
- [20261226](20261226-batch-folder-reads.md) Reuse the owner Job when moving a selection of Runs
- [20261226](20261226-move-jobs.md) Move shared Runs once and keep new Runs in the current Job folder
- [20261226](20261226-cli-directories.md) Resolve quoted storage paths without creating a literal home prefix
- [20261226](20261226-first-write.md) Publish complete sampling defaults and clean failed lock candidates
- [20261226](20261226-run-lookup.md) Reuse a prepared statement for Run lookups
- [20261226](20261226-adaptive-lease-reads.md) Reduce Run reads during adaptive scheduling with an empty queue
- [20261226](20261226-usage-shared-batches.md) Read each shared solve once when summarizing resource usage
- [20261226](20261226-causal-diagnostics.md) Compute historical forecast errors from observations as they become known
- [20261226](20261226-worker-lease-snapshot.md) Derive node capacity and active leases from the same read
- [20261226](20261226-scheduler-allocation.md) Reuse per-card capacity within one multi-role allocation
- [20261226](20261226-run-stream.md) Bound pending Run updates per client and isolate waiter read failures
- [20261226](20261226-feedback-queue-state.md) Read queue state directly during feedback ranking
- [20261226](20261226-queue-resource-copy.md) Copy only resource fields changed by queue reservations
- [20261226](20261226-scheduler-passes.md) Reuse rejection checks and avoid repeated queue history
- [20261226](20261226-package-first-launch.md) Open the local workspace directly from package instructions
- [20261226](20261226-guide-workflows.md) Separate previews from submissions in the CLI guides
- [20261226](20261226-deadlines.md) Keep background checks and long Run deadlines active across storage failures
- [20261226](20261226-install-journey.md) Distinguish the installed and source versions and explain removal
- [20261226](20261226-queue-owner-read.md) Check queue protection without loading the full owner Run
- [20261226](20261226-runs-filter-text.md) Reuse unchanged Run text during search
- [20261226](20261226-resource-queue-search.md) Reuse the Run index for resource queue searches
- [20261226](20261226-queue-reads.md) Read only the queued Run fields needed by resources, heartbeats and estimates
- [20261226](20261226-disk-accounting.md) Leave incomplete Run size readings open for another scan
- [20261226](20261226-worker-storage.md) Verify the worker data directory during code bundle transfers
- [20261226](20261226-image-cancellation.md) Keep image inspection failures separate from cancellation
- [20261226](20261226-launch-recovery.md) Recover a created Docker container after a failed startup write
- [20261226](20261226-process-start.md) Persist the process identity before releasing a native command
- [20261226](20261226-database-writes.md) Preserve storage errors and keep Run changes atomic after SQLite rollback
- [20261226](20261226-remote-mirror.md) Protect local files while copying remote records
- [20261226](20261226-cli-reuse.md) Reuse the active daemon, accepted Run identities and common sweep settings
- [20261226](20261226-run-group-cost.md) Reuse Run group statistics while navigating
- [20261226](20261226-multi-method-scans.md) Avoid repeated trial scans for multi-method summaries and reports
- [20261226](20261226-benchmark-inputs.md) Report invalid submission and registration options before opening inputs or connecting
- [20261226](20261226-admission-fields.md) Validate only the stored Run fields used for lease accounting
- [20261226](20261226-report-filter-cost.md) Avoid recalculating the duration distribution for each search keystroke
- [20261226](20261226-job-only-result.md) Read job records without current trials when opening a published result
- [20261226](20261226-local-start-count.md) Count all pending local starts without reading full Run history
- [20261226](20261226-artifact-preview-updates.md) Keep an unchanged artifact preview during elapsed time updates
- [20261226](20261226-updated-trial-outputs.md) Refresh reports and grader results after a same-path rewrite
- [20261226](20261226-experiment-summary-export.md) Reuse method summaries in experiment exports
- [20261226](20261226-experiment-export-memory.md) Stream evaluation details into experiment exports
- [20261226](20261226-revision-lookup.md) Resolve parent method revisions without retaining complete evaluations
- [20261226](20261226-export-file-receipt.md) Keep experiment file receipts short
- [20261226](20261226-repeated-cli-selection.md) Collect repeated CLI options and filter exported jobs in linear time
- [20261226](20261226-cli-output-files.md) Write evaluation configurations and artifacts to the requested local paths
- [20261226](20261226-imported-task-rows.md) Parse selected task IDs once during browser import
- [20261226](20261226-task-file-characters.md) Scan task names without allocating an array per ID
- [20261226](20261226-split-task-inputs.md) Avoid reading task file trees for a split
- [20261226](20261226-task-split-listing.md) Reuse the supported task listing for split allocation
- [20261226](20261226-frozen-task-digests.md) Reuse digests during frozen task file import
- [20261226](20261226-evaluation-selection-sets.md) Avoid duplicate task sets during evaluation checks
- [20261226](20261226-task-selection-renders.md) Reuse the selected task set while editing an evaluation
- [20261226](20261226-job-file-selection.md) Keep task imports and search results aligned with the visible step
- [20261226](20261226-explicit-split-manifest.md) Keep an explicitly chosen split manifest attached to the task selection
- [20261226](20261226-evaluation-preset-selection.md) Open the requested benchmark when restoring an evaluation draft
- [20261226](20261226-task-file-paths.md) Honor explicit CLI task selection files and their adjacent manifests
- [20261226](20261226-usage-page-start.md) Return to the first visible task after paging resource usage
- [20261226](20261226-trial-matrix-columns.md) Keep the selected configuration visible in the Trial matrix
- [20261226](20261226-result-filter-counts.md) Count result options within the selected Trials
- [20261226](20261226-filtered-trial-navigation.md) Return to the same filtered Trial list from Solve and Verify
- [20261226](20261226-checkpoint-resume-hints.md) Show usable checkpoint recovery commands
- [20261226](20261226-cleanup-inspection.md) Point failed evaluation waits to the affected Run
- [20261226](20261226-cli-run-commands.md) Show copyable commands when inspecting Runs and recovering waits
- [20261226](20261226-cli-output-and-calibration.md) Respect slow log readers and calibration wait limits, show historical verification Runs
- [20261226](20261226-linked-evaluation-tasks.md) Keep linked task selections and files with their source environment
- [20261226](20261226-evidence-score-pages.md) Reduce work on the first page of a large score query
- [20261226](20261226-evidence-reads.md) Read the latest trajectory error and reuse Run queries
- [20261226](20261226-evidence-selection-inputs.md) Preserve explicit sample selection in queries and exports
- [20261226](20261226-evidence-cursor-revision.md) Pin the original report in evidence pagination hints
- [20261226](20261226-scoring-trial-reads.md) Skip batch plans when reading report evidence
- [20261226](20261226-evidence-pagination.md) Continue evidence queries supplied as JSON
- [20261226](20261226-smoke-cleanup.md) Explain why a successful smoke command can block submission
- [20261226](20261226-hardware-feasibility.md) Reuse hardware probes without computing admission on each submission
- [20261226](20261226-run-check-latency.md) Run independent preflight checks concurrently and catch invalid folders before smoke runs
- [20261226](20261226-run-page-keys.md) Page Run keys before reading documents
- [20261226](20261226-retained-job-reads.md) Decode stored Jobs and report revisions one row at a time
- [20261226](20261226-history-cursors.md) Seek to Run and evaluation history cursors
- [20261226](20261226-group-wait.md) Reuse terminal results in text group waits
- [20261226](20261226-group-targets.md) Resolve complete Run groups before waiting or confirming deletion
- [20261226](20261226-state-ownership.md) Keep live registrations and admission tied to the original state directory
- [20261226](20261226-temporary-ownership.md) Check temporary process inputs before creating or removing them
- [20261226](20261226-bundle-reuse.md) Release unused uploads and verify cached worker bundles before admission
- [20261226](20261226-cleanup-retry.md) Bound cleanup retries and recheck blocked credentials after repairs
- [20261226](20261226-live-storage.md) Check the active data path before changing storage settings
- [20261226](20261226-folder-export.md) Export complete records without overwriting linked files
- [20261226](20261226-registry-recovery.md) Keep Run recovery, cancellation and filtered logs available after profile damage
- [20261226](20261226-private-registries.md) Preserve damaged local registrations and diagnose them without revealing private fields
- [20261226](20261226-local-footprint.md) Validate configured paths and keep adapter source directories clean
- [20261226](20261226-record-files.md) Read Run evidence safely and preserve replaced directories during deletion
- [20261226](20261226-history-guards.md) Checkpoint and registration safeguards for long Run histories
- [20261226](20261226-temporary-env.md) Keep private Docker inputs short-lived
- [20261226](20261226-process-plans.md) Retain managed process plans with their Runs
- [20261226](20261226-release-package.md) Shared adapter build and installed CPU tutorial
- [20261226](20261226-storage-root.md) Keep retained records bound to their data directory
- [20261226](20261226-state-space.md) Protect space for local state and pause new dispatch
- [20261226](20261226-process-snapshots.md) Confirm untagged native snapshots and coalesce Docker scans
- [20261225](20261225-daemon-lifecycle.md) Local daemon discovery, shutdown and state directories
- [20261225](20261225-sdk-install.md) Evaluation SDK installation from read-only CLI packages
- [20261225](20261225-product-polish.md) Local storage, installation and first evaluation
- [20261225](20261225-review-integrity.md) Submission integrity, restart recovery and comparable evaluation results
- [20261224](20261224-main-review.md) Release assets, recovery, evaluation consistency and portable execution
- [20261221](20261221-workspace-failure-feedback.md) Retain failed workspace traces and deliver errors to HarnessGrad
- [20261220](20261220-scorer-retry-miniswe.md) Bounded scorer retries and MiniSWE editor completion
- [20261220](20261220-daemon-write-stalls.md) Batched sample writes, NORMAL WAL sync and cleanup retries beside dispatch
- [20261220](20261220-evaluation-consistency.md) Image deadlines, remote phases, scoring previews and Agent version pins
- [20261220](20261220-orbit-integration.md) Process cancellation, recovery, remote requeue and scheduling integration
- [20261220](20261220-schedule-analysis.md) Schedule window analysis, call coverage and recorded queue reasons
- [20261219](20261219-ssh-pool-ux.md) SSH observation, placement feedback and retained solve export
- [20261219](20261219-ssh-resource-pool.md) SSH resource pool, interactive placement and portable evaluation solves
- [20261219](20261219-schedule-timing.md) Per-Run workspace Agent and gateway call timing
- [20261219](20261219-schedule-trace.md) Schedule export and interactive inspection
- [20261219](20261219-bench-reservations.md) Opt-in local benchmark reservations independent of execution limits
- [20261219](20261219-rsi-scheduling-p2.md) Distinguish shared gateway waits and recover from prolonged single-slot admission
- [20261219](20261219-rsi-scheduling-p1.md) Confirm I/O pressure and separate host and inference admission limits
- [20261219](20261219-rsi-scheduling-delivery.md) Prioritize complete RSI reports and recover admission below the initial limit
- [20261219](20261219-rsi-scheduling-p0.md) Opt-in RSI structure, first-lease coverage and bounded admission recovery
- [20261219](20261219-scheduling-model.md) Scheduling inputs, per-task requirements, resource controls and feedback objectives
- [20261217](20261217-sampling-config.md) Configurable Run and node sampling with windowed history
- [20261217](20261217-adaptive-concurrency.md) Shared adaptive Docker admission and window evidence
- [20261217](20261217-online-forecasts.md) Shared online scheduling estimates from a cold start
- [20261217](20261217-static-split-progress.md) Static chain quotas and measured framework progress
- [20261217](20261217-online-lpt-caas.md) Online LPT, adapted CAAS, cold starts and independent scheduling fallbacks
- [20261217](20261217-core-quality.md) Integration audit, reproducible replay, evidence and queue scaling
- [20261217](20261217-feedback-scheduling.md) Feedback-aware local Run ordering, causal SDK estimates and decision traces
- [20261216](20261216-scheduling-p2.md) Multi-chain replay, contention estimates, scheduling baselines and feedback-aware admission
- [20261215](20261215-scheduling-p0.md) Phase 0 scheduling measurements, derived profiles, SDK callbacks and offline replay

- [20261215](20261215-release-030.md) Orbit 0.3.0 release checks, installation guides and evaluation overview
- [20261213](20261213-evaluation-core-refactor.md) Audit and refactor plan; compose-aware process shim; official Harbor Trial runtime; four-layer reshaping (executor/, bench engine/adapters/library, scheduler); OSB merge-gate fixes

- [20261213](20261213-architecture-review.md) Clarify Harness identity, report delivery and the boundary between evaluation and scheduling

- [20261213](20261213-orbit-architecture.md) Define the target architecture, module interfaces and migration checks for both mainlines

- [20261211](20261211-slim-design.md) Slim design.md to boundaries, contracts and decisions; move the taxonomy vocabulary to a guide

- [20261209](20261209-bench-cleanup-recovery.md) Reconcile recovered cleanup failures without changing benchmark scores

- [20261209](20261209-mainline-refactor.md) Refocus docs on benchmark onboarding and resource scheduling; add the scheduling design and plan

- [20261209](20261209-evaluation-read-recovery.md) Bounded SDK recovery for transient report and artifact reads

- [20261209](20261209-swebench-workspace.md) Canonical workspace preparation, full public candidate instructions and benchmark-owned patch collection

- [20261209](20261209-bench-wait-recovery.md) Retry temporary completion reads without cancelling or resubmitting evaluation work

- [20261209](20261209-docker-concurrency.md) Live Docker concurrency limits using existing resource leases

- [20261202](20261202-catalog-method-counts.md) Deduplicate benchmark configuration Job counts across identical aliases

- [20261202](20261202-sample-plan-import.md) Make frozen sample-plan removal, replacement and file-read recovery explicit in Web

- [20261202](20261202-method-history-usage.md) Preserve configuration/Agent history and count each Job once per Agent or external entrypoint

- [20261202](20261202-lineage-parent-history.md) Resolve retained RSI parent revisions beyond the recent-job list

- [20261202](20261202-catalog-selection.md) Navigate and recover selected local setups across filters, matrix views and failed reads

- [20261202](20261202-catalog-history.md) Preserve catalog and compatibility evidence across retained benchmark history

- [20261202](20261202-history-independent-recovery.md) Recover older calibration budgets, completion and cancellation across full retained history

- [20261202](20261202-policy-calibration-inputs.md) Bind policy calibration to the latest selected and reviewed sample plan

- [20261202](20261202-gpu-scheduling-guidance.md) Explain GPU capacity accounting and shared request setup in Resources

- [20261202](20261202-calibration-request-recovery.md) Recover ordinary benchmark calibrations using existing submission identities

- [20261202](20261202-resource-display-evidence.md) Keep Run and Trial resource displays consistent with independent sampling evidence

- [20261202](20261202-registration-resource-preview.md) Review resource-file defaults and inherited task overrides before registering a benchmark

- [20261202](20261202-resource-sampling-coverage.md) Separate resource measurement coverage from initialized records and independent failures

- [20261202](20261202-configuration-history.md) Keep configuration trends attached to explicit selections and recover failed metric reads

- [20261202](20261202-evaluation-comparison.md) Manage historical comparison selections and reuse saved metadata with recoverable reads

- [20261202](20261202-evaluation-history.md) Search retained evaluations before pagination and continue history with stable cursors

- [20261202](20261202-evaluation-list-recovery.md) Recover evaluation-list reads without losing filters or comparison selections

- [20261202](20261202-resource-node-recovery.md) Preserve the selected resource node when its report disappears

- [20261202](20261202-catalog-evidence-scope.md) Scope calibration and method evidence to matching registration settings

- [20261202](20261202-catalog-registration-cache.md) Keep task coverage attached to its registration and ignore obsolete adapter checks

- [20261202](20261202-catalog-freshness.md) Preserve successful task-list timestamps and distinguish catalog reads from adapter rechecks

- [20261202](20261202-bundled-benchmark-guides.md) Read installed benchmark guides in Web and CLI without starting preparation

- [20261202](20261202-failure-budget-advice.md) Keep resource-failure suggestions attached to each attempt's actual budget

- [20261202](20261202-preparation-modes.md) Explain manual benchmark preparation and keep definition import inputs unambiguous

- [20261202](20261202-service-sizing-advice.md) Keep aggregate service CPU/RAM use separate from main-container sizing advice

- [20261202](20261202-preparation-recovery.md) Recover benchmark preparation reads and keep operations attached to the selected Run

- [20261202](20261202-resource-advice-rounding.md) Keep sufficient resource budgets from being raised solely by size rounding

- [20261202](20261202-resource-advice-scope.md) Keep resource advice within one frozen benchmark setup and use a repeatable request baseline

- [20261202](20261202-ram-sizing-evidence.md) Require completed measurements before suggesting smaller benchmark RAM budgets

- [20261202](20261202-device-capacity.md) Preserve distinct device capacity during queue protection and show shared device availability

- [20261202](20261202-scheduler-freshness.md) Recheck current resources and worker state after asynchronous eligibility checks

- [20261202](20261202-resource-refresh-coalescing.md) Share concurrent hardware probes and keep resource refresh state visible

- [20261202](20261202-service-gpu-ownership.md) Attribute service/benchmark child GPU memory to the parent Run

- [20261202](20261202-measured-cpu-admission.md) Attribute CPU capacity to recent Run measurements and expose idle/unknown usage

- [20261202](20261202-remote-record-draining.md) Drain final remote records and keep CLI/Web updating until collected

- [20261202](20261202-remote-cleanup-recovery.md) Retain remote reservations and recover cleanup after lost contact

- [20261202](20261202-docker-permission-diagnostics.md) Surface Docker namespace and system diagnostics

- [20261202](20261202-startup-capacity.md) Align preflight and worker placement with startup protection

- [20261202](20261202-host-memory-reservations.md) Retain host RAM reservations across scheduling passes and worker delays

- [20261202](20261202-gpu-observation-reliability.md) Preserve whole-card GPU occupancy and unknown measurements

- [20261202](20261202-resource-queue-navigation.md) Search queued experiments and inspect shared worker capacity

- [20261202](20261202-resource-review-ui.md) Readable resource queues and reliable refresh feedback

- [20261202](20261202-queue-capacity-protection.md) Protect capacity for long-waiting experiments and explain queue decisions

- [20261202](20261202-gpu-usage-feedback.md) Measure per-card GPU peaks and review resource sizing in Web

- [20261202](20261202-gpu-memory-scheduling.md) Share GPU capacity through per-card memory reservations and live usage

- [20261201](20261201-rsi-request-recovery.md) Saved candidate recovery and evaluation request identity
- [20261201](20261201-run-creation-recovery.md) Recover uncertain environment creation without duplicate Runs

- [20261201](20261201-rsi-evidence-access.md) RSI frozen task files, historical evidence and state recovery

- [20261128](20261128-logs-preflight-adapter-fixes.md) Log-tail callers, auth networking and adapter boundary validation

- [20261117](20261117-benchmark-resource-preparation.md) Unified official-source benchmark resource preparation

- [20260929](20260929-ts-rewrite-r0.md) R0: TypeScript rewrite skeleton (Orbit)
- [20260930](20260930-r1-research-loop.md) R1: single-node research loop
- [20260930](20260930-r4-multinode.md) R4: multi-node placement
- [20261001](20261001-code-review.md) Full-branch review: fixes and tidy-up of implemented code
- [20261002](20261002-cpu-external-load.md) CPU admission counts CPU use outside Orbit
- [20261006](20261006-gpu-processes.md) Who holds each GPU
- [20261008](20261008-preflight-smoke.md) Pre-flight checks and smoke runs
- [20261015](20261015-bundle-upload-eof.md) Drain bundle uploads through EOF
- [20261015](20261015-hot-paths.md) Hot-path performance and resource use
- [20261015](20261015-security-hardening.md) Security hardening
- [20261015](20261015-state-integrity.md) State and data integrity
- [20261016](20261016-run-checkpoints.md) Failed-run checkpoints and session continuation
- [20261103](20261103-snapshot-index-race.md) Preserve Git snapshot race detection
- [20261104](20261104-p5-core-capabilities.md) P5：资源与执行能力（设备、按卡型分配、结束阶段持久化）
- [20261104](20261104-p7-scale.md) P7：规模与可靠性（对账回收、主机保护、能力路由、catalog）
- [20261105](20261105-start-watchdog.md) 启动看门狗：镜像拉取与构建的期限
- [20261106](20261106-gpu-sharing.md) Joint GPU admission and shared GPU memory budgets

## Agents, auth, plugins, notifications

- [20261227](20261227-catalog-history-reads.md) Keep sample plans out of Agent and benchmark catalog reads
- [20261226](20261226-codex-probe.md) Keep Codex version checks out of the user login directory
- [20261226](20261226-plugin-source.md) Keep default plugin sources and explicit local paths distinct
- [20261226](20261226-local-login.md) Separate local device login prompts from profile results
- [20261226](20261226-agent-lookup.md) Resolve one Agent without sorting and parsing every definition
- [20261226](20261226-agent-probes.md) Recheck updated Agent CLIs and share concurrent version probes
- [20261226](20261226-resource-listing-errors.md) Surface resource file errors in task and coverage text
- [20261226](20261226-benchmark-resources.md) Check resource files before benchmark discovery and reject blocking inputs
- [20261226](20261226-large-summary-inputs.md) Keep large sample inputs out of evaluation list reads
- [20261226](20261226-overview-summaries.md) Reuse unchanged Job summaries across Overview requests
- [20261226](20261226-review-during-rescore.md) Keep evidence links on the correct trial while rescoring
- [20261226](20261226-matrix-task-column.md) Keep task names visible in wide evaluation matrices
- [20261226](20261226-artifact-list-renders.md) Reuse the artifact listing during unrelated Run updates
- [20261226](20261226-trial-id-search.md) Find a Trial from a CLI report by its Trial or Run ID
- [20261226](20261226-timing-return-position.md) Restore the timing table position after inspecting a Run
- [20261226](20261226-configuration-chart-links.md) Open setup chart results without reloading the application
- [20261226](20261226-pasted-job-search.md) Find evaluations and setups by pasting names
- [20261226](20261226-configuration-history-navigation.md) Return to the same row in setup history and keep the chart readable
- [20261226](20261226-configuration-table-paint.md) Limit repainting when searching long setup histories
- [20261226](20261226-configuration-filter-render.md) Keep setup history responsive while filtering the configuration names
- [20261226](20261226-matrix-position.md) Keep the selected column when returning to an evaluation matrix
- [20261226](20261226-conversation-reconnect.md) Keep the synthetic conversation visible across reconnects
- [20261226](20261226-comparison-history-entries.md) Restore the comparison row on browser Back and Forward
- [20261226](20261226-comparison-return.md) Restore the comparison position after inspecting a score
- [20261226](20261226-method-comparison-inputs.md) Skip comparison data for a single evaluation per condition
- [20261226](20261226-configuration-history-pairs.md) Skip Trial details when configuration history has no other revision to compare
- [20261226](20261226-configuration-history-reads.md) Load live Trial details only for methods with valid results
- [20261226](20261226-method-task-sets.md) Reuse live task sets and compare stored overrides directly
- [20261226](20261226-method-comparisons.md) Reuse ordered history for configuration comparisons
- [20261226](20261226-settings-profile-copy.md) Copy one authentication command at a time
- [20261226](20261226-profile-test-evidence.md) Associate credential test results with the current profile
- [20261226](20261226-profile-onboarding.md) Guide evaluation setup to the selected Agent
- [20261226](20261226-agent-profile-shortcut.md) Open the credential command for the selected Agent in place
- [20261226](20261226-compatibility-selection.md) Keep compatibility actions near the selected cell
- [20261226](20261226-agent-catalog-trials.md) Summarize Trials only for Agent CLI usage in the catalog
- [20261226](20261226-agent-catalog-evidence.md) Read a single valid Trial for each Agent evidence link
- [20261226](20261226-setup-prompts.md) Make profile commands usable and stop repeating storage setup hints
- [20261226](20261226-agent-version-hint.md) Include the required profile in Agent version examples
- [20261226](20261226-agent-install.md) Isolate Agent installs and protect in-use releases during removal
- [20261220](20261220-miniswe-rsi.md) Editable mini-SWE-agent workspace and fixed HarnessGrad editor
- [20261218](20261218-harbor-cancellation.md) Give Docker a separate deadline to confirm Agent cancellation and skip grading on failure
- [20261219](20261219-workspace-trajectory-owner.md) Publish private workspace trajectories with the Agent home owner
- [20261218](20261218-agent-return.md) Allow for slow Docker dispatch when returning private Agent transcripts
- [20261215](20261215-d1-harness-core.md) D1.1–D1.4 Harness launch, admission, portable identity and shared framework interfaces
- [20261215](20261215-d1-harness-audit.md) D1 Agent and Harness audit, offline reproductions and design for reusable RSI configurations

- [20261114](20261114-bench-task-sets.md) E1: reproducible task splits and frozen job selections

- [20261114](20261114-trajectory-export.md) X1: filtered ATIF packages and Chat JSONL export

- [20261113](20261113-run-trajectory.md) Run trajectory generation, storage, API/CLI and session projection
- [20261113](20261113-native-atif-import.md) T5 first package: native Harbor/Cua ATIF adoption
- [20261113](20261113-trajectory-environment.md) T4: environment records linked to ATIF steps
- [20261113](20261113-token-accounting.md) T3: session token accounting in Runs, reports and comparisons
- [20261112](20261112-atif-trajectory.md) ATIF contract and native Codex / Claude Code converters

- [20260930](20260930-r2-auth-notify.md) R2: agent auth profiles and notifications
- [20261103](20261103-agent-registry.md) Agent 注册表与自定义 Agent
- [20261106](20261106-codex-gui.md) Codex GUI 能力验证与启用
- [20261106](20261106-codex-startup-validity.md) Codex 启动配置失败的评测有效性

## Bench core: protocol, validity, metrics, reports

- [20261229](20261229-sdk-receipt-recovery.md) Keep accepted Job identities after a receipt write failure
- [20261229](20261229-git-resource-branches.md) Verify and reuse detached Git branch downloads
- [20261227](20261227-rescore-selection.md) Reject invalid rescore filters before modifying trials
- [20261227](20261227-pinned-inspection.md) Reuse a published revision across separate trial inspections
- [20261227](20261227-sdk-evidence-pages.md) Check evidence pages before delivering samples
- [20261227](20261227-sdk-request-planning.md) Validate SDK request IDs before saving a ticket
- [20261227](20261227-history-search.md) Search large evaluation plans and read-only history
- [20261227](20261227-submission-consistency.md) Keep frozen tasks and submission receipts consistent
- [20261227](20261227-process-fixture-cleanup.md) Isolate process fixtures and verify Docker startup recovery
- [20261227](20261227-rerun-inputs.md) Validate experiment reruns and evidence task lists before connecting
- [20261226](20261226-cli-evaluation-inputs.md) Validate evaluation and setup requests before connecting
- [20261226](20261226-calibration-teardown.md) Finish synthetic calibration recovery before closing SQLite
- [20261226](20261226-conditional-evaluation-reads.md) Skip repeated reads of unchanged evaluation details and pending waits
- [20261226](20261226-tutorial-conflicts.md) Reject tutorial directory conflicts before creating temporary files
- [20261226](20261226-report-read-pages.md) Read short report Run documents in batches
- [20261226](20261226-report-cleanup.md) Avoid rebuilding shared cleanup reports for each batch member
- [20261226](20261226-cancel-open-trials.md) Limit cancellation work to pending trials and active Runs
- [20261226](20261226-job-deletion-scope.md) Reject a confirmed Job deletion when the retained Runs have changed
- [20261226](20261226-active-plans.md) Share immutable plans across interleaved evaluations with bounded retention
- [20261226](20261226-solve-staging.md) Roll back generated candidate and MCP inputs on failed Run admission
- [20261226](20261226-sdk-history-artifacts.md) Collect SDK history artifacts as each page arrives
- [20261226](20261226-export-profile-reads.md) Load profiles once per nonempty export page
- [20261226](20261226-paged-export.md) Write exported sample evidence one page at a time
- [20261226](20261226-sdk-history-rows.md) Stream score entries when rebuilding SDK history
- [20261226](20261226-adopted-sample-reads.md) Reduce temporary allocations when reading adopted samples
- [20261226](20261226-sdk-snapshot-memory.md) Release candidate bytes between SDK snapshot checks
- [20261226](20261226-trajectory-page-memory.md) Keep raw trajectory copies only for shared Runs within an evidence page
- [20261226](20261226-sdk-wait-resume.md) Show the Job ID when an SDK wait loses the connection
- [20261226](20261226-sdk-invalid-details.md) Include the affected Trial and a follow-up command in SDK evaluation errors
- [20261226](20261226-sdk-scope-memory.md) Reduce temporary memory when matching report samples to an SDK ticket
- [20261226](20261226-checkpoint-plan-reuse.md) Reuse an identical request plan on SDK checkpoint replay
- [20261226](20261226-rsi-cli-selection.md) Use the SDK default command in HarnessGrad and FlashRSI
- [20261226](20261226-sdk-cli-fallback.md) Find Orbit from an unactivated Python virtual environment
- [20261226](20261226-sample-stream-memory.md) Release completed SDK evidence pages before reading more
- [20261226](20261226-sdk-query-bytes.md) Send compact UTF-8 evidence queries from the evaluation SDK
- [20261226](20261226-sdk-utf8.md) Use UTF-8 for SDK subprocesses and persisted text
- [20261226](20261226-failed-harness-copy.md) Keep changed Harness files after a failed preflight
- [20261226](20261226-sdk-preparation.md) Avoid partial tickets and repeated snapshots after rejected SDK preparation
- [20261226](20261226-listing-storage.md) Keep manifest task listings on the selected Orbit data disk
- [20261226](20261226-python-tutorial.md) Register the CPU tutorial with the Python launcher's private interpreter
- [20261226](20261226-atomic-consolidation.md) Roll back retry adoption when obsolete Run records cannot be removed
- [20261226](20261226-report-waits.md) Check one blocked Trial before rebuilding a pending evaluation report
- [20261226](20261226-calibration-copy.md) Describe the selected baselines and model grading
- [20261226](20261226-control-lineage.md) Ignore hidden source fields when only baseline methods remain
- [20261226](20261226-calibration-inputs.md) Keep calibration counts faithful to keyboard input
- [20261226](20261226-calibration-polling.md) Poll running calibration Jobs without reloading every Trial
- [20261226](20261226-policy-progress.md) Distinguish manual policy rescoring from cleanup
- [20261226](20261226-current-report-status.md) Read latest report status without decoding the entire plan
- [20261226](20261226-method-summary-selection.md) Read summaries only for methods the page displays
- [20261226](20261226-compatibility-inputs.md) Build compatibility from listings and matching history
- [20261226](20261226-compatibility-history.md) Keep calibration evidence out of compatibility refreshes
- [20261226](20261226-manifest-result-arrays.md) Score large arrays in manifest results
- [20261226](20261226-manifest-listing-cost.md) Use a single manifest per listing and load task details on demand
- [20261226](20261226-pinned-report-reads.md) Skip frozen job plans for historical report reads
- [20261226](20261226-benchmark-assets.md) Resolve benchmark guides and runners from their own installation
- [20261226](20261226-copy-source-history.md) Identify previous evaluations and keep loaded setup choices
- [20261226](20261226-group-notification-cost.md) Stop processing group notifications when a member is active
- [20261226](20261226-queue-assignment.md) Separate manual assignment from resource waits in evaluation history
- [20261226](20261226-copy-list-refresh.md) Refresh evaluation choices without clearing an unfinished setup
- [20261226](20261226-guide-language-button.md) Keep the language button inside the guide header at large text sizes
- [20261226](20261226-exact-task-selection.md) Select one task by its full ID in the evaluation form
- [20261226](20261226-onboarding-feedback.md) Show tutorial and import errors beside the operation
- [20261226](20261226-catalog-local-names.md) Match local setup names in CLI catalog searches
- [20261226](20261226-setup-name-search.md) Find benchmarks by their local registration names
- [20261226](20261226-manual-registration-instructions.md) Show the required definition for manual benchmark imports
- [20261226](20261226-registration-listing-cost.md) Skip unused content digests during registration
- [20261226](20261226-registration-status.md) Show queue and cleanup progress for detached downloads and preparations
- [20261226](20261226-dataset-registration-paths.md) Show the downloaded file in dataset registration instructions
- [20261226](20261226-direct-dataset-options.md) Honor file names and explicit selection options in dataset pulls
- [20261226](20261226-pull-progress.md) Show reusable download references and the wait before registration
- [20261226](20261226-dataset-registration-hints.md) Print the installed adapter paths for dataset registration
- [20261226](20261226-pull-commands.md) Retain checksums and file selection in exported pull commands
- [20261226](20261226-experiment-inputs.md) Read piped experiment configurations and reject conflicting options early
- [20261226](20261226-evidence-owners.md) Check shared Run ownership without loading every scoring history
- [20261226](20261226-export-selection.md) Reuse reports across export formats and group official results once
- [20261226](20261226-evaluation-tasks.md) Sample tasks efficiently and retain valid selections when copying a Job
- [20261226](20261226-accepted-run-folder.md) Reuse the current Job folder on Run acceptance
- [20261226](20261226-trial-plans.md) Reuse a frozen plan and yield during long Trial and cancellation batches
- [20261226](20261226-tutorial-field-errors.md) Show invalid tutorial options by field
- [20261226](20261226-tutorial-steps.md) Use registration validation once in the generated CPU tutorial
- [20261226](20261226-benchmark-onboarding.md) Validate local definitions and preserve working registrations on empty Harbor imports
- [20261226](20261226-job-stop.md) Exclude queued siblings from scheduling as soon as Job cancellation commits
- [20261226](20261226-trial-storage.md) Retry Trial transitions after storage errors and avoid premature scores
- [20261226](20261226-pending-batch-members.md) Read pending members when rejecting a batch
- [20261226](20261226-embodied-catalog.md) Compute the profile digest once per generated task catalog
- [20261226](20261226-batch-results.md) Reuse shared Runs and speed up evaluation selection and comparison
- [20261226](20261226-report-value-fold.md) Aggregate official results without retaining per-sample copies
- [20261226](20261226-report-owner-index.md) Reuse the sample plan index when assigning report costs
- [20261226](20261226-report-costs.md) Index usage costs within a report selection
- [20261226](20261226-download-integrity.md) Verify local files before reuse and keep interrupted transfers with their source
- [20261226](20261226-download-paths.md) Reserve download directories across pulls and preparation
- [20261226](20261226-report-retries.md) Recover report publication and calibration after storage failures
- [20261226](20261226-sample-plan-parse.md) Parse the submitted sample plan once
- [20261226](20261226-submit-cost.md) Reuse task lookups and daemon capabilities during submission
- [20261226](20261226-comparison-metrics.md) Aggregate scores in place and keep CLI comparison columns compact
- [20261226](20261226-comparison-cost.md) Index Trials and paired tasks for large comparisons
- [20261226](20261226-preview-reads.md) Share concurrent task and compatibility reads during evaluation setup
- [20261226](20261226-trial-policy-lookup.md) Read a fresh policy deadline only for policy checks
- [20261226](20261226-completion-reads.md) Read Run completion evidence in order by page
- [20261226](20261226-trial-creation.md) Create a batch of Trials under one SQLite savepoint
- [20261226](20261226-batch-budget-comparison.md) Avoid hashing each budget when grouping adjacent samples
- [20261226](20261226-group-read-pages.md) Finish internal group reads at the last partial page
- [20261226](20261226-trial-history.md) Account for every retained Run during Trial recovery and timeline reads
- [20261226](20261226-terminal-evaluation-result.md) Show evaluation results after an interactive wait
- [20261226](20261226-run-wait.md) Wait for an evaluation submitted with bench run
- [20261226](20261226-evaluation-wait.md) Check evaluation completion and retained leases in the daemon
- [20261226](20261226-status-summary-reads.md) Reuse the pending count when filtering evaluation history
- [20261226](20261226-evaluation-summaries.md) Return lightweight evaluation pages and reuse unchanged scores
- [20261226](20261226-report-versions.md) Load compact report revisions and one selected report
- [20261226](20261226-manifest-cache.md) Recover invalid manifest task caches
- [20261226](20261226-fresh-file-reuse.md) Avoid caching fresh file contents within one timestamp tick
- [20261226](20261226-portable-inputs.md) Reuse verified solve inputs across retries
- [20261217](20261217-dataset-pull-experiment-config.md) `orbit pull` dataset catalog and versions, pinned Agent releases, experiment config export and rerun
- [20261215](20261215-d3-evaluation-engine.md) D3 attempt adoption, recovery and report publication
- [20261215](20261215-d2-benchmark-core.md) D2.1–D2.5 integration paths, preparation plans, benchmark input pins and framework controls
- [20261215](20261215-d2-benchmark-design.md) D2 benchmark audit, 65 integration paths and plan for real RSI evaluation

- [20261215](20261215-evidence-api-plan.md) Phase D priorities for RSI experiments and acceptance criteria for on-demand evidence queries
- [20261215](20261215-d5-rsi.md) D5 resumable SDK measurements, revision-bound feedback and optional framework integrations
- [20261215](20261215-d4-evidence.md) D4 report-pinned verdicts, trajectory versions and evidence queries for CLI, HTTP and SDK

- [20261123](20261123-bench-seed-preflight.md) Validate seed-based benchmark submissions

- [20261117](20261117-remaining-benchmarks-main-merge.md) Reconcile expanded benchmark catalog with main and resource preparation

- [20261116](20261116-benchmark-taxonomy-evidence.md) Audit benchmark classification against implemented protocols and restore missing catalog families

- [20260930](20260930-r3-bench.md) R3: benchmarks on the Run / lease model
- [20261003](20261003-bench-adapter-protocol.md) Bench adapter protocol and ResearchClawBench
- [20261003](20261003-bench-resources-usage.md) Per-task bench resources and measured run usage
- [20261004](20261004-bench-validity-checks.md) Bench validity: Agent errors and hidden ASI scorer failures
- [20261005](20261005-bench-metrics.md) Bench metrics declared by adapters
- [20261008](20261008-bench-rescore.md) Rescore bench trials without rerunning the Agent
- [20261009](20261009-bench-timeout-classification.md) Cross-adapter timeout classification
- [20261010](20261010-bench-consolidate.md) Consolidate completed benchmark retries
- [20261011](20261011-bench-append-tasks.md) Append completed benchmark tasks
- [20261013](20261013-agent-failure-reconcile.md) Reconcile terminal Agent failures before consolidation
- [20261015](20261015-agent-failure-skip-verify.md) Skip verification when the Agent could not use its model
- [20261015](20261015-bench-adapters.md) Bench and adapter correctness
- [20261015](20261015-bench-failed-retry-consolidation.md) Explicit consolidation of failed attempts
- [20261015](20261015-bench-invalid-attempt-consolidation.md) Retain completed invalid retry attempts
- [20261103](20261103-eval-identity.md) 评测身份、官方口径与报告修订（P2）
- [20261104](20261104-p65-integration.md) P6.5：接入层（覆盖盘点、自动校准、Harbor GPU 补全、L1 清单、L2 SDK）
- [20261110](20261110-bench-adapter-organization.md) Bench adapter organization
- [20261111](20261111-drop-legacy-categories.md) Drop legacy categories from code, and audit hotspots
- [20261111](20261111-bench-core-decoupling.md) Decouple bench core from specific benchmarks, split calibration and trial views
- [20261111](20261111-bench-trial-machine.md) Move the trial state machine out of BenchService
- [20261112](20261112-trial-review-views.md) Trial page: tests and rubric views, grouped evidence, leaner header

## Harbor and code / research benchmarks

- [20261226](20261226-adapter-preparation.md) Recover RLE-Bench preparation and avoid unused HarnessGrad copies
- [20261226](20261226-harbor-preflight.md) Check the Harbor interpreter before the first manual evaluation
- [HarnessGrad score scale](20261218-harnessgrad-score-scale.md) — explicit unit fitness with original benchmark evidence.
- [Loop command identities](20261218-loop-atif.md) — distinct shell call and observation pairs within one reply.
- [Terminal-Bench 2.1 and workspace RSI](20261218-tb21-rsi.md) — independent Hub recipe, declared Agent ATIF and execution bundles.
- [Harbor verifier cache](20261218-verifier-cache.md) — stage a pinned uv archive only after Agent execution.
- [SWE-bench Verified and Terminal-Bench 4.1.1](20261217-swe-tb411.md) — pinned preparation, image inventories, Harbor resources and fixed RSI splits.
- [20261214](20261214-retire-ts-harbor.md) Retire TS Harbor execution and preserve historical reports
- [20261214](20261214-harbor-migration.md) Official Harbor preparation, direct evidence and native bridges
- [20261214](20261214-benchmark-routes.md) Execution paths, Harbor source identity and Terminal-Bench comparisons

- [Remaining benchmark integrations](20261116-remaining-benchmarks.md)
- [Native tool-service startup](20261117-tool-service-sockets.md)
- [Unified RSI benchmark evaluation](20261207-rsi-benchmark-evaluation.md) — replace native task delegation with benchmark-owned evaluation.
- [SWE-bench Verified and live HarnessGrad evaluation](20261207-swebench-verified-rsi.md) — official dataset identity, evaluator parity and framework integration.

- [20261117](20261117-native-adapter-review-fixes.md) Native adapter CLI networking and SWE-bench identity

- [20261116](20261116-batch-external-entrypoint.md) Fix batch adapter external entrypoint contract and regression coverage
- [20261116](20261116-benchmark-expansion.md) Sequential plan and validation for twelve additional benchmarks
- [20261009](20261009-asi-runner-timeouts.md) ASI runner compatibility and execution status
- [20261009](20261009-asi-verify-budgets.md) ASI native verification budgets
- [20261010](20261010-harbor-collect-hooks.md) Harbor collect hooks and Terminal-Bench 4.0 coverage
- [20261010](20261010-harbor-shared-verifier.md) Harbor shared verifier mode (after phase)
- [20261010](20261010-harbor-sidecars.md) Service containers for Harbor docker-compose tasks
- [20261010](20261010-harbor-verifier-modes.md) Harbor verifier modes and task settings
- [20261010](20261010-harness-parity.md) Agent harness parity with Harbor, benchmark versions
- [20261017](20261017-longds-bench.md) LongDS-Bench adapter
- [20261105](20261105-sample-bfcl-multiturn.md) BFCL multi-turn category sample
- [20261105](20261105-sample-tau2.md) Direct τ²-bench user-session sample
- [20261105](20261105-samples-c1-c7.md) C1 / C7 样板：HumanEval（固定输入）与 TextArena（游戏）
- [20261110](20261110-benchmark-gaps.md) Native benchmark integrations and availability
- [20261116](20261116-hle-with-tools.md) Public HLE with restricted web/code tools and native-prompt grading
- [20261110](20261110-harbor-verifier-gpu-models.md) Preserve Harbor verifier GPU model requirements

## GUI benchmarks

- [20261102](20261102-gui-bench-web.md) GUI benchmark Web workflow
- [20261102](20261102-gui-browsergym.md) GUI phase one: BrowserGym / MiniWoB
- [20261103](20261103-gui-bench-research.md) GUI benchmark infrastructure research
- [20261104](20261104-p3-browsergym-efe.md) P3：BrowserGym 全套与 EFE 原条件任务
- [20261104](20261104-p5a-gui-hub-adapters.md) P5-A：GUI hub 外部适配器（并行线 A）
- [20261104](20261104-p6-cli-agent-bridge.md) P6 + P5-Web：CLI Agent 的 GUI 桥与场景化 Trial 视图（并行线 B）
- [20261104](20261104-p6-mainline.md) P6 主线：CLI Agent 桥的通用化、MCP 接线与 EFE coding agent

## Embodied: policies and native benchmarks

- [20261128](20261128-native-evaluation-review-baseline.md) Stable review baselines for native evaluations
- [20261127](20261127-native-recording-timelines.md) Basic native timelines from recorder metadata
- [20261124](20261124-robotwin-current-source.md) Unify native RoboTwin on the current upstream revision
- [20261124](20261124-libero-official-source.md) Prepare native LIBERO from its official repository
- [20261121](20261121-embodied-review-follow-up.md) Embodied review follow-up
- [20261121](20261121-embodied-pending-review.md) vla-eval receipts and BEHAVIOR source registration
- [20261122](20261122-embodied-evidence-follow-up.md) Embodied evidence follow-up
- [20261122](20261122-embodied-audit-recovery.md) Embodied audit recovery and validation
- [20261122](20261122-embodied-branch-review-fixes.md) Embodied branch review fixes
- [20261122](20261122-vla-eval-task-identity.md) Stable vla-eval task identities

- [20261113](20261113-behavior-robotagent.md) BEHAVIOR-1K and RobotAgentBench: adapters implemented; native calibration deferred

- [20261103](20261103-embodied-infra-research.md) 具身评测与调度基础设施源码调研
- [20261104](20261104-p4-policy.md) P4：Policy 路线与按角色分配 GPU
- [20261105](20261105-embodied-eval.md) Independent policies and native embodied benchmarks
- [20261106](20261106-embodied-batches.md) Fixed sequential embodied solve batches
- [20261106](20261106-embodied-endpoints.md) GR00T and OpenVLA-OFT endpoints, native SimplerEnv WidowX
- [20261106](20261106-policy-calibration.md) Bounded policy integration checks
- [20261107](20261107-embodied-review.md) Review fixes after merging the embodied integration
- [20261107](20261107-groot-google.md) GR00T N1.7 and native SimplerEnv Google Robot
- [20261107](20261107-libero-suites.md) LIBERO Object, Goal and Long coverage
- [20261107](20261107-robocasa365.md) Native RoboCasa365 Atomic-Seen
- [20261107](20261107-robocasa365-gr00t-n15.md) GR00T N1.5 on native RoboCasa365 Atomic-Seen
- [20261107](20261107-robotwin.md) Native RoboTwin 2.0 Clean
- [20261108](20261108-embodied-calvin-xvla.md) Native CALVIN ABC→D and RoboTwin X-VLA
- [20261108](20261108-embodied-native-expansion.md) SmolVLA, MolmoAct2, ManiSkill3 and Meta-World
- [20261108](20261108-libero-90.md) Native LIBERO-90 catalog
- [20261108](20261108-libero-90-rlinf.md) RLinf OpenVLA-OFT on native LIBERO-90
- [20261108](20261108-libero-timeline.md) LIBERO episode timeline
- [20261108](20261108-robocasa365-task-sets.md) RoboCasa365 multitask coverage
- [20261108](20261108-robotwin-review-fixes.md) RoboTwin sample rejection and CUDA build argument
- [20261108](20261108-robotwin-suites.md) RoboTwin 2.0 Clean and Randomized suites
- [20261108](20261108-robotwin-timeline.md) RoboTwin episode timeline
- [20261108](20261108-simplerenv-task-sets.md) SimplerEnv native catalogs and evaluation settings
- [20261109](20261109-embodied-benchmark-coverage.md) Native embodied benchmark coverage
- [20261109](20261109-libero-plus.md) Native LIBERO-Plus
- [20261109](20261109-openwam.md) OpenWAM VLABench policy
- [20261109](20261109-rlbench.md) Native RLBench
- [20261109](20261109-robocasa-v02.md) Native RoboCasa v0.2
- [20261109](20261109-robocasa365-diffusion-policy.md) Diffusion Policy on native RoboCasa365 Atomic-Seen
- [20261109](20261109-robodojo-robolab.md) Native RoboDojo and RoboLab integration
- [20261109](20261109-vlabench.md) Native VLABench
- [20261110](20261110-embodied-harness-benchmarks.md) Embodied harness benchmarks
- [20261110](20261110-robomimic.md) Native RoboMimic
- [20261110](20261110-vima-bench.md) Native VIMA-Bench
- [20261110](20261110-colosseum-v2.md) Native Colosseum V2
- [20261110](20261110-libero-pro.md) Native LIBERO-PRO
- [20261110](20261110-molmospaces.md) Native MolmoSpaces MS manipulation
- [20261110](20261110-vla-arena.md) Native VLA-Arena
- [20261111](20261111-embodied-directory.md) Native embodied adapter directory layout
- [20261111](20261111-embodied-policy-expansion.md) Native embodied policy expansion
- [20261112](20261112-dm05-vla-arena.md) DM0.5 on native VLA-Arena
- [20261112](20261112-fast-vla-robotwin.md) Fast-VLA on native RoboTwin 2.0
- [20261112](20261112-bigym2.md) Native BiGym 2.0 learned-policy evaluation
- [20261112](20261112-cliport.md) Native CLIPort language-conditioned evaluation
- [20261113](20261113-fast-wam.md) Fast-WAM on native LIBERO Spatial
- [20261113](20261113-lingbot-va.md) LingBot-VA on native RoboTwin 2.0 Clean
- [20261113](20261113-robotwin-september.md) RoboTwin 2.0 September suites
- [20261113](20261113-groot-n17-refresh.md) GR00T N1.7 inference refresh
- [20261113](20261113-fast-wam-libero-suites.md) Fast-WAM LIBERO suites and LeRobot 0.7.0
- [20261113](20261113-molmobot-v2.md) Native MolmoBot v2 evaluation
- [20261113](20261113-lingbot-vla-v2.md) LingBot-VLA 2.0 on native RoboTwin
- [20261114](20261114-libero-mem.md) Native LIBERO-Mem with ordered subgoals
- [20261114](20261114-eb-navigation.md) Native EB-Navigation and matched SeeNav/Qwen policies
- [20261114](20261114-eb-navigation-review.md) EB-Navigation policy input video and planner regression
- [20261114](20261114-vln-chores-hssd.md) Native CHORES and HSSD-OV with SPOC, FLaRe and LightNav-0
- [20261115](20261115-embodied-evidence-coverage.md) Native embodied verification and official score coverage
- [20261115](20261115-embodied-shared-reference.md) Shared frozen reference in native embodied Solve evidence
- [20261116](20261116-seenav-fallbacks.md) SeeNav fallback diagnostics in Trial evidence
- [20261116](20261116-hy-embodied-vla.md) Hy-Embodied-0.5-VLA on native RoboTwin 2.0
- [20261116](20261116-motus.md) Motus on native RoboTwin 2.0
- [20261116](20261116-robomme-hy-vla-motus.md) Native RoboMME and the no-history π₀.₅ baseline
- [20261116](20261116-robocasa365-diffusion-refresh.md) RoboCasa365 Diffusion Policy horizon update
- [20261116](20261116-maniskill3-refresh.md) ManiSkill 3.0.1 for tabletop tasks and Plate-25
- [20261116](20261116-metaworld-refresh.md) Meta-World 3.1.1 and MuJoCo 3.3.0
- [20261116](20261116-embodied-catalog-checkpoints.md) Embodied product catalog and CHORES checkpoint scope
- [20261116](20261116-embodied-agent-adapter-maintenance.md) Cadence and preparation fixes for embodied Agent adapters
- [20261116](20261116-agent-setup-deadline.md) Agent installation deadline and EmbodiedLab native stop reason
- [20261117](20261117-galaxea-vla-g05.md) GalaxeaVLA G0.5 on native RoboTwin 2.0
- [20261114](20261114-xiaomi-robocasa365.md) Xiaomi-Robotics-1 on native RoboCasa365
- [20261114](20261114-gigaworld-robocasa365.md) GigaWorld-Policy-0.1 on native RoboCasa365

## Web, catalog and taxonomy

- [20261229](20261229-task-list-retry.md) Allow a task listing retry while compatibility checks are pending
- [20261227](20261227-history-polling.md) Revalidate unchanged configuration and evaluation history
- [20261227](20261227-report-cleanup-refresh.md) Refresh reports and resource measurements after repair or consolidation
- [20261227](20261227-first-registration-refresh.md) Recover an open evaluation form after first registration
- [20261227](20261227-storage-copy.md) Preserve manual copy and selection when clipboard access fails
- [20261227](20261227-matrix-return-focus.md) Resume keyboard navigation at the selected report score
- [20261227](20261227-compatibility-refresh.md) Wait for independent workspace reads in browser checks
- [20261227](20261227-evaluation-refresh.md) Disable refresh controls before the next read starts
- [20261227](20261227-run-id-navigation.md) Keyboard review of long Run deletion lists
- [20261227](20261227-report-publication.md) Recover a report opened just before publication
- [20261227](20261227-workbench-startup-ci.md) Check workbench recovery by main frame navigation
- [20261226](20261226-guide-troubleshooting.md) Find installation and storage recovery steps from the public guide
- [20261226](20261226-trial-keyboard-return.md) Return keyboard focus to the selected Trial after Back
- [20261226](20261226-registration-navigation.md) Protect benchmark drafts and pending registration on navigation
- [20261226](20261226-trial-rescore-recovery.md) Offer a reusable evaluation setup after an unstarted solve
- [20261226](20261226-hidden-tables.md) Pause hidden history tables and elapsed clocks
- [20261226](20261226-short-page-errors.md) Keep reload, retry and note recovery reachable on short screens
- [20261226](20261226-installer-copy.md) Keep copy feedback attached to the selected installation command
- [20261226](20261226-storage-refresh.md) Recheck inconsistent workbench disk reports together
- [20261226](20261226-sdk-readonly.md) Document SDK installation with a read-only v0.3.0 CLI
- [20261226](20261226-guide-search.md) Keep bilingual guide search and language switching in context
- [20261226](20261226-ime-submit.md) Protect composition input from workbench shortcuts and form submission
- [20261226](20261226-log-feedback.md) Distinguish unreadable logs from empty output
- [20261226](20261226-python-setup-paths.md) Find virtual environment setup and use the SDK with a separate interpreter
- [20261226](20261226-resource-recovery.md) Retain remote queue positions and verify host state before updating it
- [20261226](20261226-first-evaluation-refresh.md) Refresh first-run guidance when a benchmark is registered from the CLI
- [20261226](20261226-site-performance.md) Avoid unused guide artwork and pause the homepage phase control on focus
- [20261226](20261226-run-event-review.md) Page historical events and resume incremental reads across Run tabs
- [20261226](20261226-run-log-review.md) Resume live logs after search and bound terminal formatting work
- [20261226](20261226-run-storage-review.md) Keep confirmed Runs in scope and page large directory lists
- [20261226](20261226-site-entry.md) Restore mobile menu focus and sync localized page metadata
- [20261226](20261226-run-workdir.md) Show the actual container or host working directory in Run details
- [20261226](20261226-diff-review.md) Bound large patch previews and distinguish missing evidence from a clean tree
- [20261226](20261226-timing-report.md) Refresh Job timing when a report revision arrives
- [20261226](20261226-trial-return.md) Return to the current Trial page and show the first row after paging timing data
- [20261226](20261226-review-links.md) Recover from ambiguous report links without choosing a revision
- [20261226](20261226-run-focus.md) Keep Run shortcuts on their original rows across live updates
- [20261226](20261226-delayed-reading.md) Preserve reading position while the homepage and guide finish loading
- [20261226](20261226-compare-matrix.md) Preserve the comparison direction and page the task matrix
- [20261226](20261226-browser-fixtures.md) Run catalog and conversation checks without fixed ports or a running daemon
- [20261226](20261226-evidence-file-switching.md) Reuse the file listing when switching evidence
- [20261226](20261226-retry-grader-evidence.md) Retry a failed grader output read without switching tabs
- [20261226](20261226-compare-registrations.md) Reuse registration digests within catalog queries
- [20261226](20261226-compare-links.md) Preserve the metric and show tasks after removing a comparison column
- [20261226](20261226-comparison-preparation.md) Preserve the selected execution route from benchmark comparison
- [20261226](20261226-registration-alias.md) Resolve registration paths consistently in benchmark preparation
- [20261226](20261226-preparation-route.md) Keep a uniquely selected execution path when preparing a benchmark
- [20261226](20261226-preparation-feedback.md) Bring preparation results and errors into view
- [20261226](20261226-pinned-run-evidence.md) Resolve a single Run link in a published report
- [20261226](20261226-invalid-trial-jump.md) Bring invalid Trials and new result pages into view
- [20261226](20261226-next-failure-navigation.md) Find the next failed Trial without copying the entire list
- [20261226](20261226-remote-run-content.md) Keep remote Run details readable while records sync
- [20261226](20261226-matrix-sample-position.md) Show the first Trial when opening a matrix cell
- [20261226](20261226-trial-scroll.md) Restore the reading position after visiting a Trial
- [20261226](20261226-trial-viewport.md) Reserve room for scoring evidence in short viewports
- [20261226](20261226-live-calibration.md) Distinguish calibration results from Job completion in evaluation details
- [20261226](20261226-inspect-registration-command.md) Print the registration command for a single benchmark entry
- [20261226](20261226-inspect-next-step.md) Show the next command after benchmark inspection
- [20261226](20261226-quick-start.md) Move optional diagnostics out of the first CPU example
- [20261226](20261226-mixed-taxonomy.md) Reduce temporary objects when merging task classifications
- [20261226](20261226-default-taxonomy.md) Reuse default classifications for uniform task lists
- [20261226](20261226-cleanup-notices.md) Review leftover files and images after deleting records or merging retries
- [20261226](20261226-filtered-prompts.md) Navigate only visible prompts in filtered sessions
- [20261226](20261226-trajectory-profile-reads.md) Read current profiles once per synchronous trajectory pass
- [20261226](20261226-log-match-position.md) Reveal the selected match in long log lines
- [20261226](20261226-log-backlog.md) Read accumulated CLI log output in larger chunks
- [20261226](20261226-session-refresh.md) Refresh the visible session and link current Run IDs
- [20261226](20261226-session-continuation.md) Keep a session continuation pending across navigation and protect drafts
- [20261226](20261226-guide-upgrade.md) Keep the upgrade section visible when searching and switching languages
- [20261226](20261226-run-notes.md) Detect concurrent Run note edits and retain local drafts on conflicts
- [20261226](20261226-workbench-navigation.md) Restore evaluation pages and avoid rebuilding reports on unrelated events
- [20261226](20261226-queue-assignment-sync.md) Recover manual Run assignment details after a workbench disconnect
- [20261226](20261226-site-search.md) Keep the focused benchmark search visible on narrow screens
- [20261226](20261226-unsaved-changes.md) Protect unsaved workbench edits during navigation
- [20261226](20261226-site-navigation.md) Preserve reading position across languages and link local HTML files
- [20261226](20261226-web-boot.md) Give a failed workbench load a visible recovery path
- [20261226](20261226-registration-draft.md) Preserve edited benchmark definitions across failed reads and form switches
- [20261226](20261226-schedule-selection.md) Keep the selected Run when it matches the new schedule filters
- [20261226](20261226-run-keyboard.md) Keep Run shortcuts on the focused row
- [20261226](20261226-shared-trial-links.md) Keep the selected Trial when opening a shared solve
- [20261226](20261226-evaluation-refresh.md) Preserve reviewed tasks and explain available results
- [20261226](20261226-log-navigation.md) Keep log search and error jumps in view
- [20261226](20261226-trial-navigation.md) Reuse a Job and its selected report across consecutive Trial reviews
- [20261226](20261226-evaluation-review.md) Show pending stops and keep failure navigation usable through rescoring
- [20261226](20261226-guide-installation.md) Preserve selected installation steps across languages and text zoom
- [20261226](20261226-submission-draft-reads.md) Reuse the saved request during submission and retry
- [20261226](20261226-submission-help.md) Preserve selections while checking setup and clarify policy commands
- [20261226](20261226-evaluation-navigation.md) Defer recovery lookups and filter unknown results directly
- [20261226](20261226-workbench-reconnect.md) Refresh Run snapshots after disconnected streams without reviving deleted Runs
- [20261226](20261226-schedule-filters.md) Keep large scheduling filters usable on small screens
- [20261226](20261226-site-delivery.md) Fit the homepage introduction, actions and install commands on mobile
- [20261226](20261226-legacy-reports.md) Recover failed reads and reset older Trial previews when switching files
- [20261226](20261226-overview-reads.md) Keep Overview activity visible during partial loads and failures
- [20261226](20261226-log-reading.md) Keep paused log lines in view and bound search highlighting
- [20261226](20261226-site-text-zoom.md) Keep the homepage and guide usable with enlarged text
- [20261226](20261226-run-search-position.md) Show the first search result and clear the previous Run cursor
- [20261226](20261226-run-reads.md) Load Run evidence on demand and refresh new verification phases
- [20261226](20261226-leave-configuration-check.md) Allow navigation back during a configuration check
- [20261226](20261226-job-form.md) Copy configurations without fetching sample plans and discard outdated checks
- [20261226](20261226-calibration-startup.md) Read just the calibration plans for startup timers and rescores
- [20261226](20261226-calibration-recovery.md) Distinguish rejected calibration inputs from an interrupted submission
- [20261226](20261226-first-run.md) Stop first-run commands on error and recover a calibration
- [20261226](20261226-web-entry.md) Revalidate the installed workbench after an upgrade
- [20261226](20261226-runs-history.md) Page Run groups and preserve partial history after failed reads
- [20261226](20261226-run-evidence-ui.md) Keep Run log, preview and download state tied to the current selection
- [20261226](20261226-long-history.md) Bound evaluation polling and large result matrices
- [20261226](20261226-evaluation-workbench.md) Keep evaluation actions and report selection tied to the intended Job
- [20261226](20261226-storage-diagnostics.md) Distinguish state and output disk issues in the workbench
- [20261226](20261226-onboarding.md) Verify storage and CPU tutorial prerequisites before the first evaluation
- [20261225](20261225-run-workbench.md) Run selections, stream recovery and batch actions
- [20261225](20261225-site-navigation.md) Bilingual report links, history and command search

- [20261217](20261217-homepage-polish.md) Homepage integration search, linked grading evidence and reproducible quickstart
- [20261217](20261217-orbit-user-guide.md) Bilingual Orbit user guide with a CPU quickstart, searchable commands and links from the homepage
- [20261217](20261217-interactive-homepage.md) Interactive evaluation report, searchable benchmark directory and local quickstart

- [20261215](20261215-project-homepage.md) Standalone bilingual project homepage with local setup and CLI examples

- [20261215](20261215-web-ui-polish.md) Desktop benchmark actions, setup picker, evaluation and Run selection
- [20261215](20261215-web-workspace.md) Evaluation workspace, report review, trajectory export and resource queues

- [20261202](20261202-agent-discovery-ui.md) Responsive Agent discovery with searchable capability cards and recoverable catalog/compatibility reads

- [20261202](20261202-tutorial-registration.md) Check tutorial definitions before create-only registration and clarify onboarding steps

- [20261126](20261126-evaluation-compatibility-feedback.md) Current benchmark compatibility feedback before submission

- [20261126](20261126-benchmark-registration-review.md) Check custom definitions before explicit create-only registration

- [20261126](20261126-benchmark-selection-onboarding.md) Benchmark family selection and explicit Web tutorial generation

- [20261125](20261125-benchmark-discovery-onboarding.md) Benchmark discovery, protocol scope and safe tutorial onboarding

- [20261105](20261105-web-catalog-conversation.md) Web：Catalog / 校准总览与 C3/C4 对话视图
- [20261106](20261106-web-ia.md) Web 信息架构与方法迭代
- [20261109](20261109-benchmark-category-cards.md) Benchmark dimensions and homepage discovery
- [20261109](20261109-benchmark-library.md) Supported benchmark library
- [20261109](20261109-benchmark-taxonomy.md) Benchmark taxonomy v1 and catalog facets
- [20261110](20261110-evaluation-configurations.md) Evaluation configurations in the Web UI
- [20261112](20261112-trial-review-views.md) Trial review views and grouped evidence
- [20261112](20261112-trial-evidence-shapes.md) Native episode timelines and TextArena game conversations
- [20261126](20261126-web-native-evaluation.md) Submit and copy native policy evaluations in Web
