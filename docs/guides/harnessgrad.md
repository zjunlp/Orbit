# Retired HarnessGrad whole-experiment commands

`orbit harnessgrad` and `orbit harnessgrad-result` have been removed. They wrapped an entire
native driver in one Run and did not expose round or phase boundaries to Orbit scheduling.
Use the [per-task executor](harnessgrad-tasks.md) and [runnable demo](harnessgrad-demo.md).
Full RSI orchestration with phase-aware scheduling is not implemented by this removal.

Existing Runs and artifacts remain readable through `orbit show`, `orbit logs`,
`orbit artifacts` and `orbit artifact`; the removal does not delete their records.
Generic JSON submissions and artifact access remain available through the
[Run API](run-setup-reuse.md#submit-and-inspect-through-the-api).
