# Compare benchmark orders during RSI

Use **Evolution → Benchmark order** to compare sequences such as A → B and B → A.
The Agent carries each accepted instruction bundle into the next benchmark. Orbit freezes the
plan, checks existing execution evidence, and displays the common final evaluations. It does not
run an evolution loop or submit model calls when a plan is saved.

## Prepare the common starting point

1. Register at least two benchmarks. Use Web **New evaluation → Task source → Generate a frozen split**, or `orbit bench split`,
   to create frozen evolve / gate / final partitions. Keep those files and the exact starting instruction bundle outside the source checkout.
2. Evaluate that same starting revision on each benchmark's evolve and gate partitions, and on the
   common final datasets. Select the frozen partition in Web or use `bench run --tasks-file`, complete the evaluations, and retain exact
   immutable report references. Guard datasets also need a starting gate-partition report.
3. Prepare an admission policy for each practice benchmark. Its gate and guards must use the frozen
   gate partitions of the declared environments; final datasets are separate from stage admission.
   Reuse a saved gate policy in Web, or paste its JSON. Do not lower a statistical threshold to make
   a small development sample pass.

The initial implementation supports Codex instruction bundles and unbatched, fixed task sets.
Templates require precise bundle revisions, finished reports, clean source, and frozen E1 partitions.
Final baselines must have valid finite scores for every planned task and seed before the plan is frozen.
Web shows valid task coverage and disables incomplete final baselines. An operator may have seen those scores;
the held-out boundary here is that they are not given to the isolated editor.

## Freeze orders in Web

The page shows separate loading and retry feedback for saved comparisons, setup inputs and the
selected comparison. Refreshing keeps already loaded evidence and the current setup draft visible;
a failed refresh identifies which data is still from the previous load.

Select the common starting report, then the registered benchmark and practice template for each
stage. Set the number of editing rounds and total token allowance for a visit. Select exact gate
and guard baseline reports; Web fills an unambiguous choice automatically. Their execution conditions,
including resource overrides, are frozen along with the practice templates.

Every report choice shows its recorded metric, also displayed below the selected report. Admission
baselines must match the dataset's metric override, or the policy metric (`score` when omitted).
The page shows **Required metric** beside each gate/guard baseline; reports on the same task file
using another metric are excluded. Multiple matching reports still need an explicit choice.
Changing a policy can make a saved selection incompatible. It remains visible as **not in current
matching reports** until you choose a matching report; the page does not replace your choice silently.
These filters do not replace the daemon's full conditions and provenance checks.

Move stages up or down to construct each order, or add a reversed copy. Every order must visit every
declared benchmark exactly once with the same per-benchmark dose. Set replicates, shared final
datasets, final token reserve, and the editor model, effort and token reservation. Draft fields,
policies and order arrangement survive refresh in the current browser session.

Freezing creates an immutable plan. It does not begin a Run. A changed plan needs a new comparison.
The page shows unrun stages explicitly and offers a copyable next-step command for each order and
replicate. Its five configuration sections show readiness and total planned token allowance. Remove
accidentally added stages, orders or finals before freezing. Saved policies show their gate and guard
requirements, and frozen template links open the exact report revision. On mobile, the same progress,
next actions and result matrix remain available.

## Follow the plan from the host Agent

```sh
orbit bench curriculum list --json
orbit bench curriculum next PLAN_ID --order ab --replicate 1 --json
```

The response includes the exact parent revision, frozen stage policy, practice template and budgets.
A blocked response includes its reasons and any `budgetBlockers`, with the affected evidence IDs,
charges, limit and excess. Review these before starting more work; `curriculum show` also displays
budget and evidence problems in human-readable output.
Use the existing [isolated evolver](isolated-evolver.md) for each edit. The current helper records
parent, source job, editor model and effort as Run metadata. Orbit also checks the retained input
parent bundle, exported trial manifest, and actual editor output bundle against the evaluated child.
Keep those local editor inputs and Run outputs until the stage evidence has been attached.

For each round:

1. Evaluate the current parent on this stage's evolve tasks under the frozen template conditions.
   Reuse a report only if the exact revision and conditions match.
2. Give the isolated editor only valid evolve failure evidence. Use the frozen editor settings,
   inspect its output and run the existing bundle checks.
3. Evaluate the candidate with the frozen admission policy. Gate and guard executions must match
   their frozen baseline conditions. Only `accept` advances the parent; `reject` and `insufficient`
   retain it. Record every attempted round, including unsuccessful candidates.
4. Before each submission, reserve its expected usage from the stage allowance. Include editor
   calls, parent refreshes, smoke runs, failed attempts and retries. Token limits are checked after
   execution; they cannot interrupt a model call at an exact token count.

In Web, **Attach existing stage evidence** selects the editor Runs, evolve reports and saved gate
records. Evolve reports must match the frozen practice metric and task file for that round's parent
revision. If an older record is missing from the recent list, use **Find editor Run by ID** or
**Find gate record by ID**, review its identity and select **Use**. Basic mismatches appear immediately;
the daemon still checks complete provenance, conditions and budgets when recording evidence.
Add failed auxiliary jobs/Runs to cost accounting. Evidence drafts retain these IDs and round
selections when switching chains, leaving the page or refreshing within the same browser tab.
Drafts are separate for each plan, order, replicate, stage, endpoint and correction. A new endpoint
cannot inherit the previous version's selections. Restoring a draft does not validate its evidence;
missing or incompatible records still need attention. If browser storage is unavailable, the current
form remains usable, with a notice that refresh may lose the draft. A successful submission clears
only its unchanged draft, so a late response cannot erase newer edits. A successful attachment shows
which chain was recorded. When submitted from the keyboard, focus returns to that chain's heading
if you have not scrolled or moved to another control or workflow while waiting.

The equivalent JSON submission is:

```json
{
  "kind": "stage",
  "order": "ab",
  "replicate": 1,
  "stage": 0,
  "rounds": [
    {
      "editorRun": "EDITOR_RUN_ID",
      "training": [{"job": "EVOLVE_JOB_ID", "revision": 1, "method": "candidate"}],
      "gate": "SAVED_GATE_ID"
    }
  ],
  "extraJobs": [],
  "extraRuns": [],
  "stop": "rounds-complete"
}
```

```sh
orbit bench curriculum record PLAN_ID /private/stage-evidence.json --json
```

Stage indexes start at zero. A completed stage must contain the frozen number of actual editing
rounds; merely running benchmarks in sequence cannot complete it. Early stops, unknown usage and
exceeded budgets remain incomplete. **Correct incomplete evidence**, or an input with
`"supersedes": "PREVIOUS_EVIDENCE_ID"`, appends a correction while preserving the old record and
all previously assessed rounds and charged attempts. Corrections cannot alter frozen limits or
replace stage evidence after a later stage has been recorded.

**Budget exceeded** identifies a known overrun, with recorded charges, the frozen limit and the
amount over it. Each practice visit uses its own benchmark's frozen allowance, even when the next
input points to another stage. All final datasets in one order/replicate share that chain's final
reserve. Superseded attempts remain included through the correction and are not counted twice.
If usage or jobs are still unresolved, these charges are a known lower bound; that bound can already
exceed the limit. Missing evaluation coverage remains a separate issue.

Waiting or submitting the same evidence again cannot remove retained costs. Use **New comparison**
to open the existing setup editor and review appropriate limits; an existing editor draft is
preserved, and the old plan and evidence remain available. **Update accounting evidence** is for
eligible incomplete records whose underlying usage has actually been corrected or resolved. It
keeps previous attempts and the frozen limit. Complete valid records stay locked; a better final
score is not an accounting correction.

## Record common finals

Final candidate jobs may begin only after every order and replicate has completed its training
stages. Evaluate each chain's endpoint using the frozen final baseline conditions and task files.
Attach its immutable report in Web, or submit:

```json
{
  "kind": "final",
  "order": "ab",
  "replicate": 1,
  "dataset": "final-1",
  "report": {"job": "FINAL_JOB_ID", "revision": 1, "method": "candidate"}
}
```

A changed endpoint needs a new execution; its final trials cannot be reused across orders or
replicates. An unchanged endpoint may explicitly reuse the initial baseline, shown as **unchanged**
with no difference interval or extra independent sample.

The final form lists only datasets still awaiting evidence, and reports matching the frozen benchmark,
task file, metric and endpoint. The form shows the frozen final metric; selecting a new report never
changes that metric. If a final report has invalid or missing evaluations, its evidence stays visible
and the chain needs review. Use **Correct final evaluation**, or submit a final input with
`"supersedes": "PREVIOUS_EVIDENCE_ID"`, to attach repaired or rerun evidence for that same dataset and
endpoint. Previous attempts and costs remain included, and the original budget still applies. This
correction is allowed after other final datasets have been recorded; it never reopens training.
A fully valid final report cannot be replaced by a better-scoring report.

Historical plans frozen with an incomplete final baseline cannot continue or claim complete results.
Create a new comparison after obtaining a complete baseline; the original records remain available.
Cost/round accounting and final score validity are separate: a record with complete costs can still
need score repair. A late submission from a previous form does not close a newly selected form.

The comparison identifies each row by order, replicate and final dataset ID, including distinct
final datasets from the same benchmark. On narrow screens, the row identity stays visible while
scrolling across scores; a horizontal-scroll hint appears only when needed. The scores retain each
benchmark's native metric and paired endpoint-minus-initial difference.
Pairing requires the complete seed set per task. Invalid/missing samples and missing final evaluations
remain visible. There is no sum or ranking across benchmarks.

## Interpretation and API

This is a descriptive comparison of observed order outcomes. All chains in this daemon share its
gate family history and alpha spending, so admission power may depend on submission order. Shared
baselines, model nondeterminism and task-level confidence intervals do not establish a causal order
effect or independent-chain uncertainty. A causal study needs a separate prospective design with
adequate independent runs and controlled submission conditions. Final results must never return to
editing or admission.

Costs include declared model Runs, with shared Runs counted once across the comparison. Omitted
external calls cannot be discovered automatically. Warm development Runs are not isolated editor
evidence, and their multiple sessions do not currently have complete token aggregation. If attached
as auxiliary work, their cost remains unknown and the budget stays incomplete. Older saved evidence
containing warm Runs remains unchanged for review, but it cannot continue a chain or establish a
complete final comparison under this rule; create a new comparison with independent editor evidence. Retained files and metadata establish local
consistency, not independent attestation of an operator's earlier access to held-outs.

CLI also provides `curriculum options`, `create FILE`, and `show ID --json`. `options` returns the
available exact report references and saved policies for constructing a JSON plan. The API is:

| Route | Purpose |
| --- | --- |
| `GET /bench/curricula/options` | Eligible reports and saved admission policies |
| `GET /bench/curricula` | Frozen plans |
| `POST /bench/curricula` | Freeze a plan without starting experiments |
| `GET /bench/curricula/:id` | Plan, current and superseded evidence, next inputs and comparisons |
| `GET /bench/curricula/:id/next` | Next stage inputs for each order and replicate |
| `POST /bench/curricula/:id/evidence` | Validate and append existing execution evidence |

All routes use the existing daemon authentication. Plans and evidence remain in the existing
daemon-owned SQLite store; personal experiment results do not enter repository documentation.
