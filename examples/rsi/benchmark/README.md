# Offline RSI integration control

Three public word-copy questions with a separate private exact-answer grader. This is a synthetic
fixture for candidate transport, framework feedback and resource cleanup, not a research benchmark.

The adapter accepts the `orbit.candidate/1` protocol, plus empty/oracle calibration. A candidate writes
`answers.json`; only the verify Run can load `grader.py`. Candidate self-reported scores are ignored.
Use a prepared Python 3.12 image (PyYAML is required by the FlashRSI control candidate).

See the [integration control](../../../docs/guides/rsi-evaluation.md#reproducible-offline-control).
