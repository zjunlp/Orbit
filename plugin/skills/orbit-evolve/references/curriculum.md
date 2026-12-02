# Benchmark-order evolution

Use this workflow when asked to choose or compare the **order of practice environments** during
RSI. Order selection is not parent selection. The host Agent chooses a frozen order; Orbit supplies
execution, retained evidence and admission decisions, without an evolution scheduler.

1. Read `orbit bench curriculum next PLAN_ID --order ORDER --replicate N --json`. If there is no
   plan, use `curriculum options` and the Benchmark order Web editor, or `curriculum create FILE`,
   to freeze equal benchmark doses, a common starting revision, editor settings and common final
   conditions. Every order visits the declared benchmarks exactly once. Final baselines must have
   valid scores for every frozen task and seed.
2. Continue from the returned **exact parent** and template. Preserve its bundle. Do not restart
   each benchmark from the original version or replace the parent after a rejected edit.
3. Obtain valid failed parent trajectories only from that stage's frozen evolve partition. Use
   the existing V3 `scripts/run-isolated.mjs` helper and frozen editor model/effort. Preserve the
   readonly input directory and editor output bundle until evidence has been attached.
4. Use the frozen stage policy and gate/guard execution conditions. A candidate's independent
   evaluations must follow its editor Run. Only an accepted child becomes the next parent.
   Rejected and insufficient edits are still rounds with evidence and costs.
5. Before each model submission check the remaining stage token allowance and reserve the next
   call. Include smokes, refreshed parents, failed attempts and retries. Account for the editor
   separately; unknown usage blocks continuation and is not zero. These limits do not authorize
   work beyond the user's task and do not guarantee an exact in-call token cutoff.
6. Attach the stage's editor Run IDs, immutable evolve report references and gate IDs with
   `curriculum record PLAN_ID FILE`. Include extra failed jobs/Runs. The daemon checks the actual
   parent and output bundle digests, manifest provenance, chronology, version continuation,
   frozen conditions and available costs. Metadata and local artifact checks are consistency
   evidence, not independent proof that a person never saw held-outs.
7. Inspect the next response. Unknown costs or early stops remain incomplete. Correct a latest
   incomplete record with `supersedes` while retaining its earlier rounds and costs. Never erase
   a failed attempt, silently raise the frozen allowance or describe static evaluations as RSI.
   If `budgetBlockers` is nonempty, recorded costs already exceed a frozen stage limit or the
   chain's shared final reserve. Unknown usage may still be outstanding; the reported excess is
   then a known lower bound. Waiting, repeating the same evidence or adding attempts cannot remove
   retained costs. Only genuinely repaired usage on an already eligible incomplete record supports
   an accounting correction. Otherwise start a new comparison with reviewed limits; preserve the
   original plan and all attempts. Complete valid records remain locked.
8. Wait until **all** orders/replicates finish training before starting endpoint final jobs. Match
   the common final task files and baseline conditions. Attach exact reports; never use final
   results to choose an edit or admission. Endpoint executions are not shared between replicates.
   Invalid final coverage blocks a comparison even when cost accounting is complete. Repair invalid
   final evidence with an append-only `supersedes` record under the same endpoint and frozen
   conditions; all earlier attempts and costs remain. A valid result cannot be replaced to select a
   better score. Missing usage still blocks cost completion.

The Web comparison reports native benchmark metrics and paired differences from the common initial
version, with invalid/missing cells left visible. An unchanged endpoint may explicitly reuse its
baseline but contributes no new independent difference estimate. There is no cross-benchmark total.

Report order outcomes as observations. Chains share the daemon's gate alpha history, so admission
power can depend on submission order. Task confidence intervals, shared baselines and a small number
of chains do not demonstrate that order caused an effect. A formal causal comparison needs its own
prospective design. Baseline final scores already existed at freeze time and may be visible to the
operator; they must remain outside the isolated editor's inputs.

For the implemented request shapes and setup, see the repository guide
`docs/guides/benchmark-order.md`. Keep plans, bundles, attempts and personal results outside Git.
