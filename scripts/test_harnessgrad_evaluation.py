"""Offline doubles for the provider plus a real local solve-only shim process."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'integrations/rsi'), str(ROOT / 'packages/orbit/assets/python')]

from orbit_evals import EvaluationConflict, EvaluationError, EvaluationResult, source_digest
from orbit_evals import predict_workload, scheduling_progress
from orbit_rsi.harnessgrad import provider as harnessgrad


class FakeClient:
    def __init__(self, **options):
        self.work_root = Path(options["work_root"])
        self.work_root.mkdir(parents=True, exist_ok=True)
        self.body = None
        self.closed = 0
        self.queries = []
        self.trace = {'status': 'available', 'pinned': True, 'content': {'steps': []}}
        self.review = {}
        self.invalid = set()
        self.primary = 'score'
        self.scores = {1: 25, 2: 75}
        self.official = {'name': 'benchmark-rule', 'metric': 'score'}
        self.usage = None
        self.resumes = self.submissions = 0

    def catalog(self, benchmark, *, agent=None):
        return {'benchmarkDigest': 'sha256:' + 'a' * 64,
            'capabilities': {'candidateProtocol': 'orbit.candidate/1'},
            'official': self.official,
            'metrics': [{'name': self.primary, 'primary': True}],
            'tasks': [{'id': 'one', 'title': 'Public', 'supported': True, 'public': {'prompt': 'Solve this.'}},
                      {'id': 'two', 'title': 'Second'}]}

    def check(self, body):
        name = body["methods"][0]["name"]
        return {"revisions": {name: {"identity": {"exact": True, "digest": "sha256:" + "1"*64}}}}

    def evaluate(self, body, *, context, checkpoint, intent, on_invalid, prefetch):
        self.submissions += 1
        self.body, self.intent = body, intent
        self.prefetch, self.on_invalid = prefetch, on_invalid
        checkpoint.mkdir()
        (checkpoint / 'ticket.json').touch()
        self.entries = []
        trials = []
        name = body['methods'][0]['name']
        for task in body['tasks']:
            for seed in reversed(range(1, body['seeds'] + 1)):
                invalid = (task, seed) in self.invalid
                tid = f'{task}-{seed}'
                value = None if invalid else self.scores[seed]
                verdict = {'score': value, 'maxScore': 100, 'execution': 'succeeded'}
                row = {'task': task, 'seed': seed, 'trial': tid, 'value': value if self.primary == 'score' else 0.9,
                       'attempt': 2, 'scoring': 1, 'verdict': verdict,
                       'solveRunId': 'solve', 'verifyRunId': 'verify',
                       'evaluation': 'invalid' if invalid else 'valid'}
                if invalid:
                    row['failure'] = 'infra'
                self.entries.append(row)
                trials.append({'id': tid, 'method': name, 'task': task, 'seed': seed,
                               'solveRunId': 'solve', 'verifyRunId': 'verify',
                               'outcome': {**verdict, 'evaluation': row['evaluation']}})
        official = {'value': 0.125, 'metric': self.official.get('metric', self.primary)}
        method = {'method': name, 'official': official, 'tokenUsage': self.usage, 'entries': self.entries}
        self.result = EvaluationResult({
            'job': {'id': 'job', 'spec': body},
            'validity': {'valid': not self.invalid}, 'cleanup': {'complete': True},
            'trials': trials,
            'report': {'metric': self.primary, 'revision': 1, 'official': self.official,
                       'methods': [method]}}, self)
        return self.result

    def resume(self, checkpoint, *, intent):
        self.resumes += 1
        if self.intent != intent:
            raise EvaluationConflict('the evaluation intent changed')
        return self.result

    def query_evidence(self, body):
        self.queries.append(body)
        evidence = {
            'agent_trajectory': self.trace,
            'solve_feedback': {'status': 'available', 'content': '{"event":"fixture trace"}\n'},
            'verification': {'status': 'available', 'review': self.review},
        }
        method = self.body['methods'][0]['name']
        samples = [{**row, 'position': i, 'method': method, 'evidence': {k: evidence[k] for k in body['include']}}
                   for i, row in enumerate(self.entries)]
        return {'job': body['job'], 'reportRevision': body['reportRevision'], 'samples': samples,
                'counts': {'planned': len(samples), 'matched': len(samples), 'excluded': {}},
                'nextCursor': None}

    def close(self):
        self.closed += 1


class ProviderTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.source = self.root / 'source'
        self.source.mkdir()
        (self.source / 'agent.py').write_text('print("synthetic agent")\n')
        (self.source / 'harness.json').write_text(json.dumps({'entrypoint': 'agent.py'}))
        patcher = patch.object(harnessgrad, 'EvaluationClient', FakeClient)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.provider = harnessgrad.create_provider({'benchmark': 'fixture', 'work_root': str(self.root / 'tickets')})
        self.catalog = self.provider.catalog('external-fixture')
        self.candidate = {'schema': 'harnessgrad.evaluation-candidate/1', 'source': str(self.source),
            'digest': 'native-source-digest', 'runtime': None, 'install': None,
            'configuration': {'env': {'HG_AGENT_MODEL': 'effective-model'},
                              'credential_env': {'HG_AGENT_API_KEY': 'HG_AGENT_API_KEY'}}}
        self.context = {'dataset': 'external-fixture', 'round': 0, 'artifacts_dir': str(self.root / 'round')}
        (self.root / 'round').mkdir()

    def test_framework_revision_tracks_reviewed_benchmark_content(self):
        native = self.provider.client.catalog("fixture")
        self.provider.client.catalog = lambda name, agent=None: native
        def revision():
            return self.provider.catalog("fixture")["benchmark"]["revision"]
        self.assertEqual(revision(), native["benchmarkDigest"])
        native["benchmarkContentDigest"] = "sha256:" + "b" * 64
        first = revision()
        self.assertEqual(first, revision())
        native["benchmarkContentDigest"] = "sha256:" + "c" * 64
        self.assertNotEqual(first, revision())

    def test_official_score_and_raw_trials_are_preserved(self):
        result = self.provider.evaluate(self.candidate, ['one'], 2, self.context)
        self.assertEqual(result['aggregate']['value'], 0.125)
        self.assertEqual(result['measurement']['per_task'], {'one': 50})
        self.assertEqual(result['measurement']['per_task_trials'], {'one': [25, 75]})
        self.assertIn('fixture trace', result['measurement']['traces']['one'])
        execution = self.provider.client.body['methods'][0]['candidate']
        self.assertEqual(execution['env']['HG_AGENT_MODEL'], 'effective-model')
        self.assertEqual(execution['passEnv'], ['HG_AGENT_API_KEY'])
        self.assertTrue((Path(execution['source']) / '_orbit_harnessgrad.py').is_file())
        self.assertEqual(execution['feedback'], 'candidate-trace.jsonl')
        self.assertEqual(self.provider.client.prefetch, ())
        self.assertEqual(self.provider.client.on_invalid, 'return')
        query, = self.provider.client.queries
        self.assertTrue(query['content'])
        self.assertEqual(query['reportRevision'], 1)
        self.assertCountEqual(query['include'], ['verification', 'solve_feedback'])
        self.assertEqual(execution['digest'], source_digest(execution['source']))
        self.assertEqual(self.provider.client.body['expectedBenchmarkDigest'], 'sha256:' + 'a' * 64)

    def test_unit_scale_preserves_official_evidence_and_separates_recovery(self):
        options = dict(self.provider.options, score_scale='unit')
        provider = harnessgrad.create_provider(options)
        provider.client.official['unit'] = 'task'
        catalog = provider.catalog(self.context['dataset'])
        self.assertEqual(catalog['metric'], {'name': 'score', 'direction': 'maximize',
                                             'scale': 'unit', 'native_range': [0, 100]})
        args = (self.candidate, ['one'], 2, self.context)
        result = provider.evaluate(*args)
        self.assertEqual(result['aggregate']['metric'], catalog['metric'])
        self.assertEqual(result['aggregate']['value'], 0.00125)
        self.assertEqual(result['report']['methods'][0]['official']['value'], 0.125)
        measured = result['measurement']
        self.assertEqual(measured['per_task'], {'one': 0.5})
        self.assertEqual(measured['per_task_trials'], {'one': [0.25, 0.75]})
        self.assertEqual(measured['trial_verdicts']['one'][0]['score'], 0.25)
        self.assertEqual(measured['verdicts']['one']['evidence']['value'], 25)
        self.assertIn('0.25', measured['verdicts']['one']['detail'])
        self.assertEqual(result, provider.recover(*args))
        self.assertEqual(provider.client.submissions, 1)
        self.provider.client = provider.client
        self.provider.catalog(self.context['dataset'])
        with self.assertRaises(EvaluationConflict):
            self.provider.recover(*args)

    def test_unit_scale_preserves_missing_samples_and_valid_zeros(self):
        p = harnessgrad.create_provider(dict(self.provider.options, score_scale='unit'))
        p.client.official['unit'] = 'sample'
        p.client.primary = 'resolved'
        p.client.scores = {1: 0, 2: 100}
        p.client.invalid.add(('two', 2))
        p.catalog(self.context['dataset'])
        result = p.evaluate(self.candidate, ['one', 'two'], 2, self.context)
        self.assertFalse(result['validity']['valid'])
        self.assertIsNone(result['aggregate']['value'])
        measured = result['measurement']
        self.assertEqual(measured['per_task_trials'], {'one': [0, 1]})
        self.assertEqual([v['score'] for v in measured['trial_verdicts']['two']], [0, None])
        self.assertIsNone(measured['invalid']['two']['trials'][0]['value'])

    def test_unit_scale_keeps_a_missing_official_metric_invalid(self):
        p = harnessgrad.create_provider(dict(self.provider.options, score_scale='unit'))
        p.client.primary = 'resolved'
        p.client.scores[1] = None
        p.catalog(self.context['dataset'])
        result = p.evaluate(self.candidate, ['one'], 2, self.context)
        self.assertFalse(result['validity']['valid'])
        self.assertIsNone(result['aggregate']['value'])
        self.assertNotIn('one', result['measurement']['per_task'])
        trials = result['measurement']['trial_verdicts']['one']
        self.assertEqual([v['score'] for v in trials], [None, 0.75])

    def test_unit_scale_requires_a_valid_range_and_respects_the_lower_bound(self):
        p = harnessgrad.create_provider(dict(self.provider.options, score_scale='unit'))
        p.client.official.update(metric='other', unit='task')
        p.client.primary = 'other'
        native = p.client.catalog('fixture')
        p.client.catalog = lambda name, agent=None: native
        for bounds in (None, [0, 0], [2, 1], [0, float('inf')], ['a', 'z']):
            native['metrics'][0]['range'] = bounds
            with self.assertRaisesRegex(ValueError, 'range'):
                p.catalog(self.context['dataset'])
        native['metrics'][0]['range'] = [-1, 1]
        p.catalog(self.context['dataset'])
        args = (self.candidate, ['one'], 1, self.context)
        result = p.evaluate(*args)
        self.assertEqual(result['aggregate']['value'], 0.5625)
        self.assertEqual(result['measurement']['per_task'], {'one': 0.95})
        self.assertEqual(result['measurement']['verdicts']['one']['evidence']['value'], 0.9)
        native['metrics'][0]['range'] = [0, 1]
        p.catalog(self.context['dataset'])
        with self.assertRaises(EvaluationConflict):
            p.recover(*args)

    def test_unit_scale_rejects_out_of_range_trials_and_aggregates(self):
        p = harnessgrad.create_provider(dict(self.provider.options, score_scale='unit'))
        p.client.official['unit'] = 'sample'
        p.catalog(self.context['dataset'])
        args = (self.candidate, ['one'], 1, self.context)
        p.client.scores[1] = 101
        with self.assertRaisesRegex(EvaluationError, 'range'):
            p.evaluate(*args)
        p.client.entries[0]['value'] = 50
        p.client.entries[0]['verdict']['score'] = 50
        p.client.result['report']['methods'][0]['official']['value'] = -1
        with self.assertRaisesRegex(EvaluationError, 'range'):
            p.recover(*args)

    def test_unit_scale_does_not_promote_a_partial_aggregate(self):
        p = harnessgrad.create_provider(dict(self.provider.options, score_scale='unit'))
        p.catalog(self.context['dataset'])
        args = (self.candidate, ['one'], 1, self.context)
        p.evaluate(*args)
        p.client.result['report']['methods'][0]['official']['partial'] = True
        result = p.recover(*args)
        self.assertFalse(result['validity']['valid'])
        self.assertIsNone(result['aggregate']['value'])
        self.assertEqual(result['measurement']['per_task'], {'one': 0.25})
        self.assertEqual(p.client.submissions, 1)

    def test_explicit_native_default_reopens_existing_round(self):
        args = (self.candidate, ['one'], 1, self.context)
        original = self.provider.evaluate(*args)
        p = harnessgrad.create_provider(dict(self.provider.options, score_scale='native'))
        p.client = self.provider.client
        p.catalog(self.context['dataset'])
        self.assertEqual(p.recover(*args), original)
        self.assertEqual(p.client.submissions, 1)
        with self.assertRaisesRegex(ValueError, 'score_scale'):
            harnessgrad.create_provider(dict(self.provider.options, score_scale='percent'))

    def test_recovery_uses_existing_checkpoint_and_checks_intent(self):
        client = self.provider.client
        args = (self.candidate, ['one'], 2, self.context)
        with self.assertRaisesRegex(EvaluationConflict, 'no Orbit checkpoint'):
            self.provider.recover(*args)
        original = self.provider.evaluate(*args)
        self.assertNotIn("workload", client.body)
        with patch.object(self.provider, '_candidate', side_effect=AssertionError('candidate rebuilt')):
            self.assertEqual(original, self.provider.recover(*args))
            self.assertEqual(original, self.provider.evaluate(*args))
        self.assertEqual((client.submissions, client.resumes), (1, 2))
        for tasks, count in ((['two'], 2), (['one'], 1)):
            with self.assertRaises(EvaluationConflict):
                self.provider.evaluate(self.candidate, tasks, count, self.context)
        (self.source / 'agent.py').write_text('print("changed")')
        with self.assertRaises(EvaluationConflict):
            self.provider.recover(*args)
        self.assertEqual(client.submissions, 1)

    def test_workload_is_separate_from_candidate_and_bound_on_recovery(self):
        client = self.provider.client
        workload = {"chain": "dgm", "batch": "r1", "solveMs": 20,
                    "next": {"gapMs": 4, "workMs": 60}}
        args = (self.candidate, ["one"], 1, self.context)
        original = self.provider.evaluate(*args, workload=workload)
        self.assertEqual(client.body["workload"], workload)
        self.assertNotIn("workload", self.context)
        self.assertNotIn("workload", client.body["methods"][0])
        self.assertEqual(self.provider.evaluate(*args, workload=workload), original)
        self.assertEqual(self.provider.recover(*args, workload=workload), original)
        workload["next"]["gapMs"] = 5
        self.assertEqual(client.body["workload"]["next"]["gapMs"], 4)
        with self.assertRaises(EvaluationConflict):
            self.provider.evaluate(*args, workload=workload)
        with self.assertRaises(EvaluationConflict):
            self.provider.recover(*args)
        self.assertEqual(client.submissions, 1)

    def test_framework_schedule_reaches_the_job_and_recovery(self):
        options = {**self.provider.options, "scheduling": {"chain": "dgm", "released_at_ms": 100}}
        provider = harnessgrad.create_provider(options)
        provider.catalog("external-fixture")
        args = (self.candidate, ["one"], 1, self.context)
        with self.assertRaisesRegex(EvaluationConflict, "missing scheduling"):
            provider.evaluate(*args)
        provider.scheduling_workload(batch="train-0")
        hint = provider.scheduling_workload(batch="train-1", proposal="dgm-1", elapsed_ms=500)
        original = provider.evaluate(*args, workload=hint)
        self.assertEqual(provider.client.body["workload"]["progress"]["sumMs"], 500)
        self.assertEqual(provider.client.body["workload"]["online"], {
            "stage": "step", "previous": "train-0", "continued": True, "gapMs": 500,
        })
        self.assertEqual(provider.scheduling_workload(
            batch="train-1", proposal="dgm-1", elapsed_ms=1), hint)
        later = provider.scheduling_workload(batch="train-3", proposal="dgm-3", elapsed_ms=900)
        self.assertEqual(later["online"]["previous"], "train-1")
        saved = provider.scheduling_workload(batch="train-1")
        self.assertEqual(provider.recover(*args, workload=saved), original)
        self.assertEqual(provider.client.submissions, 1)

    def test_structure_freezes_the_plan_independently_of_improvement_progress(self):
        plan = dict(id="full-v1", method="dgm", mode="full", train=2, rounds=10,
                    separate_verifies=True)
        schedules = {"chain": "first", "released_at_ms": 100, "plan": dict(plan)}
        options = {**self.provider.options, "scheduling": schedules}
        provider = harnessgrad.create_provider(options)
        provider.catalog("external-fixture")
        schedule = provider.scheduling_workload
        # A mutated launcher configuration cannot affect a running schedule.
        schedules["plan"]["train"] = 3
        initial = schedule(batch="train-0")
        self.assertEqual(initial["structure"], {
            "version": 1, "planId": "full-v1", "measurement": 0, "stage": "train",
            "current": {"solves": 2, "separateVerifies": 2}, "remainingMeasurements": 10,
            "outgoing": {"kind": "required", "next": {
                "stage": "train", "gate": "proposal-or-replay", "solves": 2, "separateVerifies": 2}},
        })
        self.assertNotIn("next", initial)
        args = (self.candidate, ["one"], 2, self.context)
        with self.assertRaisesRegex(EvaluationConflict, "solve count"):
            provider.evaluate(self.candidate, ["one"], 1, self.context, workload=initial)
        self.assertEqual(provider.client.submissions, 0)
        original = provider.evaluate(*args, workload=initial)
        self.assertEqual(provider.client.body["workload"], initial)
        with self.assertRaises(EvaluationConflict):
            harnessgrad.create_provider(options).scheduling_workload(batch="train-0")
        for i in range(1, 11):
            kwargs = {"proposal": "dgm-1", "elapsed_ms": 20} if i == 1 else {}
            step = schedule(batch=f"train-{i}", **kwargs)
            self.assertEqual(step["structure"]["measurement"], i)
            self.assertEqual(step["structure"]["remainingMeasurements"], 10 - i)
            self.assertEqual(step["progress"]["rounds"], 1)
        self.assertEqual(step["structure"]["outgoing"], {"kind": "terminal"})
        self.assertNotIn("structure", schedule(batch="eval-0"))
        self.assertEqual(provider.recover(*args, workload=initial), original)
        self.assertEqual(provider.client.submissions, 1)
        schedules["plan"] = plan
        restored = harnessgrad.create_provider(options).scheduling_workload
        self.assertEqual(restored(batch="train-0"), initial)
        initial["structure"]["measurement"] = False
        with self.assertRaises(EvaluationConflict):
            restored.check(initial)
        for batch in ("train-11", "opro-0", "ambiguous"):
            with self.assertRaises(ValueError):
                restored(batch=batch)
        del schedules["plan"]
        with self.assertRaises(EvaluationConflict):
            harnessgrad.create_provider(options).scheduling_workload(batch="train-1")

    def test_native_plan_preserves_uncertainty_and_sibling_identity(self):
        plan = dict(id="native", method="dgm", mode="native", train=14, rounds=6,
                    separate_verifies=False)
        def schedule(**updates):
            return harnessgrad._HarnessGradSchedule(
                self.provider.client.work_root, chain=updates.get("method", "dgm"),
                released_at_ms=100, plan={**plan, **updates})

        dgm = schedule()
        hint = dgm(batch="train-1", proposal="dgm-1", elapsed_ms=123)
        self.assertEqual(hint["structure"]["outgoing"], {"kind": "conditional"})
        self.assertEqual(dgm(batch="train-1", proposal="dgm-1", elapsed_ms=777), hint)
        self.assertEqual(dgm(batch="train-3")["structure"]["measurement"], 3)
        self.assertEqual(dgm(batch="train-6")["structure"]["outgoing"], {"kind": "terminal"})
        rrsi = schedule(method="rrsi")
        self.assertEqual(rrsi(batch="train-0")["structure"]["outgoing"], {
            "kind": "conditional", "next": {
                "stage": "train", "gate": "generate", "solves": 14, "separateVerifies": 0}})
        self.assertEqual(rrsi(batch="train-6")["structure"]["outgoing"], {"kind": "terminal"})

    def test_plan_rejects_invalid_or_conflicting_configuration(self):
        plan = dict(id="full-v1", method="rrsi", mode="full", train=24, rounds=10,
                    separate_verifies=True)
        for change in ({"id": "../bad"}, {"mode": "unknown"}, {"method": "opro"},
                       {"separate_verifies": 1}, {"train": 0}, {"rounds": True},
                       {"rounds": 2**53}, {"extra": 1}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                harnessgrad._HarnessGradSchedule(self.provider.client.work_root, chain="r",
                    released_at_ms=100, plan={**plan, **change})
        with self.assertRaisesRegex(ValueError, "history"):
            harnessgrad._HarnessGradSchedule(self.provider.client.work_root, chain="r",
                released_at_ms=100, plan=plan, history=[
                    {"issued_ms": 1, "known_ms": 10, "solve_ms": [7]}])

    def test_heldout_neither_uses_warm_estimates_nor_enters_the_search_chain(self):
        options = {**self.provider.options, "scheduling": {
            "chain": "rrsi", "released_at_ms": 100,
            "history": [{"issued_ms": 1, "known_ms": 10, "solve_ms": [7]}],
        }}
        schedule = harnessgrad.create_provider(options).scheduling_workload
        self.assertEqual(schedule(batch="train-0")["solveMs"], 7)
        held = schedule(batch="eval-0")
        self.assertEqual(set(held), {"chain", "batch", "progress"})
        with self.assertRaisesRegex(ValueError, "held-out"):
            schedule(batch="eval-1", proposal="side", elapsed_ms=9)
        candidate = schedule(batch="train-1", proposal="rrsi-1", elapsed_ms=87)
        self.assertEqual(candidate["progress"]["rounds"], 1)
        self.assertEqual(candidate["online"], {
            "stage": "step", "previous": "train-0", "continued": True, "gapMs": 87,
        })

    def test_cold_start_progress_is_bound_on_recovery(self):
        workload = predict_workload([], chain="dgm", batch="r1", as_of_ms=1000,
                                    progress=scheduling_progress([400], released_at_ms=100))
        args = (self.candidate, ["one"], 1, self.context)
        original = self.provider.evaluate(*args, workload=workload)
        self.assertEqual(self.provider.recover(*args, workload=workload), original)
        workload["progress"]["sumMs"] += 1
        self.assertEqual(self.provider.client.body["workload"]["progress"]["sumMs"], 400)
        with self.assertRaises(EvaluationConflict):
            self.provider.recover(*args, workload=workload)
        self.assertEqual(self.provider.client.submissions, 1)

    def test_invalid_repetition_preserves_diagnostics_and_valid_neighbors(self):
        self.provider.client.invalid.add(('two', 2))
        self.provider.client.scores[1] = 0
        result = self.provider.evaluate(self.candidate, ['one', 'two'], 2, self.context)
        self.assertFalse(result['validity']['valid'])
        self.assertIsNone(result['aggregate']['value'])
        self.assertEqual(result['report']['methods'][0]['official']['value'], 0.125)
        measured = result['measurement']
        self.assertEqual(measured['per_task'], {'one': 37.5})
        self.assertEqual(measured['per_task_trials'], {'one': [0, 75]})
        self.assertEqual([v['score'] for v in measured['trial_verdicts']['two']], [0, None])
        failure, = measured['invalid']['two']['trials']
        self.assertEqual((failure['seed'], failure['failure'], failure['attempt']), (2, 'infra', 2))
        self.assertIn('infra', measured['invalid']['two']['detail'])
        self.assertEqual(len(measured['trial_traces']['two']), 2)

    def test_incorrect_seed_coverage_is_rejected(self):
        self.provider.evaluate(self.candidate, ['one'], 2, self.context)
        self.provider.client.entries[0]['seed'] = 1
        with self.assertRaisesRegex(EvaluationError, 'repetition'):
            self.provider.recover(self.candidate, ['one'], 2, self.context)

    def test_official_target_may_differ_from_primary(self):
        self.provider.client.primary = 'accuracy'
        catalog = self.provider.catalog(self.context['dataset'])
        self.assertEqual(catalog['metric']['name'], 'score')
        result = self.provider.evaluate(self.candidate, ['one'], 1, self.context)
        self.assertEqual(result['measurement']['per_task'], {'one': 25})
        self.assertEqual(result['measurement']['verdicts']['one']['metric'], 'score')

    def test_official_without_metric_uses_primary_and_rejects_minimize(self):
        self.provider.client.primary = 'accuracy'
        del self.provider.client.official['metric']
        catalog = self.provider.catalog(self.context['dataset'])
        self.assertEqual(catalog['metric']['name'], 'accuracy')
        result = self.provider.evaluate(self.candidate, ['one'], 1, self.context)
        self.assertEqual(result['measurement']['per_task'], {'one': 0.9})
        native = self.provider.client.catalog('fixture')
        native['metrics'][0]['higherIsBetter'] = False
        self.provider.client.catalog = lambda name, agent=None: native
        with self.assertRaisesRegex(ValueError, 'maximize'):
            self.provider.catalog('cost')

    def test_token_budget_uses_complete_deduplicated_solve_totals(self):
        client = self.provider.client
        client.usage = {'runs': 1, 'recordedRuns': 1, 'tokens': {'input': 20, 'output': 8}}
        args = (self.candidate, ['one', 'two'], 2, self.context)
        result = self.provider.evaluate(*args)
        tokens = result['measurement']['tokens']
        self.assertEqual((tokens['input'], tokens['output'], tokens['tasks_reported']), (20, 8, 2))
        client.usage['runs'] = 2
        self.assertNotIn('tokens', self.provider.recover(*args)['measurement'])

    def test_public_review_and_execution_identity_reach_native_verdict_fields(self):
        self.provider.client.review = {
            'items': [{'criterion': 'native checks', 'score': 0, 'reasoning': 'FAILED public-test-name'}],
            'details': {'resolved': False},
            'files': [{'path': 'private-evaluator-file'}], 'unknown_private': 'do not project',
        }
        result = self.provider.evaluate(self.candidate, ['one'], 1, self.context)
        verdict = result['measurement']['verdicts']['one']
        self.assertIn('FAILED public-test-name', verdict['detail'])
        self.assertEqual(verdict['evidence']['verify_run_id'], 'verify')
        self.assertEqual(verdict['evidence']['review']['details'], {'resolved': False})
        self.assertEqual(verdict['evidence']['value'], 25)
        self.assertNotIn('private-evaluator-file', json.dumps(verdict))
        self.assertNotIn('do not project', json.dumps(verdict))

    def test_registered_harness_on_cli_only_benchmark(self):
        options = {**self.provider.options, "harness": {"name": "h0", "agent": "custom", "auth": "example"}}
        provider = harnessgrad.create_provider(options)
        catalog = provider.client.catalog("fixture")
        catalog["capabilities"] = {"methods": ["cli"]}
        provider.client.catalog = lambda name, agent=None: catalog
        provider.catalog(self.context["dataset"])
        workload = {"chain": "rrsi", "batch": "r1", "solveMs": 40}
        result = provider.evaluate(self.candidate, ["one"], 2, self.context, workload=workload)
        self.assertEqual(provider.client.body["workload"], workload)
        self.assertEqual(provider.client.body["methods"], [options["harness"]])
        self.assertIn("h0", provider.client.body["expectedIdentities"])
        self.assertEqual(json.loads(result["measurement"]["traces"]["one"]), {"steps": []})
        next_round = {**self.context, "round": 1, "artifacts_dir": str(self.root / "next")}
        provider = harnessgrad.create_provider(options)
        provider.catalog(self.context["dataset"])
        with self.assertRaisesRegex(ValueError, "fixed Harness"):
            provider.evaluate({**self.candidate, "digest": "edited"}, ["one"], 2, next_round)

    def test_harbor_cli_preserves_public_goal_and_fractional_reward_on_recovery(self):
        for scale, expected in (("native", 25), ("unit", 0.25)):
            with self.subTest(scale=scale):
                self.check_harbor_reward(scale, expected)

    def check_harbor_reward(self, scale, expected):
        options = {**self.provider.options, "harness": {"name": "h0", "agent": "custom"},
                   "score_scale": scale}
        provider = harnessgrad.create_provider(options)
        client = provider.client
        client.primary = "resolved"
        client.official.update(unit="sample", errors="fail", failValue=0)
        catalog = client.catalog("fixture")
        catalog["capabilities"] = {"methods": ["cli"], "solveBackend": "process"}
        catalog["tasks"][1].update(supported=False, reason="control methods only")
        client.catalog = lambda name, agent=None: catalog
        public = provider.catalog(self.context["dataset"])
        self.assertEqual([(t["task_id"], t["goal"]) for t in public["tasks"]], [("one", "Solve this.")])
        submit = client.evaluate

        def single_run(*args, **kwargs):
            result = submit(*args, **kwargs)
            entry, = client.entries
            entry.update(verifyRunId=None, value=0, verdict={"score": 0.25, "maxScore": 1})
            result["report"]["methods"][0]["official"]["value"] = 25
            return result

        client.evaluate = single_run
        context = {**self.context, "artifacts_dir": str(self.root / scale)}
        Path(context["artifacts_dir"]).mkdir()
        args = (self.candidate, ["one"], 1, context)
        result = provider.evaluate(*args)
        self.assertEqual(provider.recover(*args), result)
        self.assertEqual(result["aggregate"]["value"], expected)
        self.assertEqual(result["measurement"]["per_task"], {"one": expected})
        verdict = result["measurement"]["verdicts"]["one"]
        self.assertEqual(verdict["score"], expected)
        self.assertEqual(verdict["evidence"]["value"], 25)
        self.assertIsNone(verdict["verify_run_id"])
        self.assertEqual(client.submissions, 1)

    def test_failed_workspace_exposes_traceback_only_from_pinned_evidence(self):
        error = ("Traceback (most recent call last):\n" + '  File "agent.py", line 42\n' * 120
                 + "AttributeError: fixture\n")
        trace = {'steps': [{'source': 'user', 'message': 'task'}, {'source': 'agent', 'message': 'before'}],
                 'final_metrics': {'extra': {'stop_reason': 'workspace_error', 'error': error}}}
        for status, pinned in [('truncated', True), ('truncated', False), ('withheld', True)]:
            with self.subTest(status=status, pinned=pinned):
                opts = {**self.provider.options, 'harness': {'name': 'h0', 'agent': 'custom'}}
                provider = harnessgrad.create_provider(opts)
                provider.catalog(self.context['dataset'])
                provider.client.invalid.add(('one', 1))
                provider.client.trace = {'status': status, 'pinned': pinned, 'content': trace}
                context = {**self.context, 'artifacts_dir': str(self.root / f'{status}-{pinned}')}
                Path(context['artifacts_dir']).mkdir()
                result = provider.evaluate(self.candidate, ['one'], 1, context)
                self.assertFalse(result['validity']['valid'])
                self.assertIsNone(result['aggregate']['value'])
                measured = result['measurement']
                verdict = measured['verdicts']['one']
                self.assertIsNone(verdict['score'])
                if pinned and status == 'truncated':
                    self.assertEqual(json.loads(measured['traces']['one']), trace)
                    self.assertIn(error, verdict['detail'])
                    self.assertIn('AttributeError: fixture', verdict['detail'][:240])
                    self.assertEqual(measured['invalid']['one']['detail'], '1: AttributeError: fixture')
                else:
                    self.assertEqual(measured['traces']['one'], '')
                    self.assertNotIn('AttributeError', json.dumps(measured))

    def test_missing_or_unpinned_trajectory_never_replaces_a_revision(self):
        for status, pinned, expected in [('available', False, 'unpinned'), ('withheld', True, 'withheld'),
                                          ('changed', True, 'changed')]:
            with self.subTest(status=status):
                options = {**self.provider.options, 'harness': {'name': 'h0', 'agent': 'custom'}}
                provider = harnessgrad.create_provider(options)
                provider.catalog(self.context['dataset'])
                provider.client.trace = {'status': status, 'pinned': pinned, 'content': {'steps': ['current']}}
                context = {**self.context, 'artifacts_dir': str(self.root / expected)}
                Path(context['artifacts_dir']).mkdir()
                result = provider.evaluate(self.candidate, ['one'], 1, context)
                self.assertTrue(result['validity']['valid'])
                self.assertEqual(result['measurement']['traces']['one'], '')
                verdict = result['measurement']['verdicts']['one']
                self.assertEqual(verdict['evidence']['trace_status'], expected)

    def test_reused_source_preserves_native_trace(self):
        selection = {"methods": [{"agent":"external", "name":"saved", "candidate":{"source":str(self.source), "feedback":"candidate-trace.jsonl"}}],
                     "expectedIdentities": {"saved":"sha256:"+"1"*64}}
        provider = harnessgrad.create_provider({**self.provider.options, "harness": selection})
        provider.catalog(self.context["dataset"])
        result = provider.evaluate(self.candidate, ["one"], 1, self.context)
        self.assertIn("fixture trace", result["measurement"]["traces"]["one"])

    def test_versioned_bundle_only_snapshots_selected_files(self):
        options = {**self.provider.options, "harness": {"name": "h0", "agent": "custom", "auth": "example"},
                   "bundle_from": "instructions"}
        provider = harnessgrad.create_provider(options)
        provider.catalog(self.context["dataset"])
        bundle = self.source / "instructions"
        bundle.mkdir()
        path = bundle / "AGENTS.md"
        path.write_text("v0")
        provider.evaluate(self.candidate, ["one"], 1, self.context)
        frozen = Path(provider.client.body["methods"][0]["bundle"])
        path.write_text("v1")
        self.assertEqual((frozen / "AGENTS.md").read_text(), "v0")
        self.assertFalse((frozen / "agent.py").exists())
        with self.assertRaisesRegex(ValueError, "relative path"):
            harnessgrad.create_provider({**options, "bundle_from": "../outside"})

    def test_bundle_preflight_failures_clean_only_the_failed_snapshot(self):
        opts = {**self.provider.options, "harness": {"name": "h0", "agent": "custom"},
                "bundle_from": "instructions"}
        provider = harnessgrad.create_provider(opts)
        provider.catalog(self.context["dataset"])
        directory = self.source / "instructions" / "nested"
        directory.mkdir(parents=True)
        file = directory / "AGENTS.md"
        file.write_text("fixture")
        args = (self.candidate, ["one"], 1, self.context)
        with patch.object(provider.client, "check", side_effect=EvaluationError("offline")):
            for _ in range(2):
                with self.assertRaisesRegex(EvaluationError, "offline"):
                    provider.evaluate(*args)
                self.assertEqual(list(provider.client.work_root.iterdir()), [])
        provider.evaluate(*args)
        frozen = Path(provider.client.body["methods"][0]["bundle"])
        other = {**self.context, "artifacts_dir": str(self.root / "other-round")}
        changed = {"revisions": {"h0": {"identity": {"exact": True, "digest": "changed"}}}}
        with patch.object(provider.client, "check", return_value=changed):
            with self.assertRaisesRegex(ValueError, "Harness changed"):
                provider.evaluate(self.candidate, ["one"], 1, other)
        self.assertEqual(list(provider.client.work_root.glob("harness-*")), [frozen.parent])
        self.assertEqual((frozen / "nested/AGENTS.md").read_text(), "fixture")
        self.assertEqual(file.read_text(), "fixture")
        provider.evaluate(*args)
        self.assertEqual((provider.client.submissions, provider.client.resumes), (1, 1))

    def test_bundle_cleanup_leaves_replaced_files_alone(self):
        opts = {**self.provider.options, "harness": {"name": "h0", "agent": "custom"},
                "bundle_from": "instructions"}
        provider = harnessgrad.create_provider(opts)
        provider.catalog(self.context["dataset"])
        directory = self.source / "instructions"
        directory.mkdir()
        (directory / "AGENTS.md").write_text("fixture")

        def exchange(body):
            path = Path(body["methods"][0]["bundle"]) / "AGENTS.md"
            path.unlink()
            path.write_text("changed")
            raise EvaluationError("offline")

        with patch.object(provider.client, "check", side_effect=exchange):
            with self.assertRaisesRegex(EvaluationError, "offline"):
                provider.evaluate(self.candidate, ["one"], 1, self.context)
        frozen, = provider.client.work_root.glob("harness-*")
        self.assertEqual((frozen / "bundle/AGENTS.md").read_text(), "changed")

    def test_candidate_protocol_is_required(self):
        original = self.provider.client.catalog('fixture')
        original['capabilities'] = {}
        self.provider.client.catalog = lambda name, agent=None: original
        with self.assertRaisesRegex(ValueError, 'candidate protocol'):
            self.provider.catalog('fixture')

    def test_official_rule_is_required(self):
        original = self.provider.client.catalog('fixture')
        original.pop('official')
        self.provider.client.catalog = lambda name, agent=None: original
        with self.assertRaisesRegex(ValueError, 'official'):
            self.provider.catalog('fixture')

    def test_unprepared_dependencies_are_rejected(self):
        (self.source / 'requirements.lock').write_text('fixture==1\n')
        self.candidate['runtime'] = {'kind': 'python', 'python': '3.12', 'requirements': 'requirements.lock'}
        with self.assertRaisesRegex(ValueError, 'dependencies are not prepared'):
            self.provider.evaluate(self.candidate, ['one'], 1, self.context)
        self.assertIsNone(self.provider.client.body)

    def test_source_preparation_rollback_and_retry(self):
        artifacts = Path(self.context['artifacts_dir'])
        args = (self.candidate, ['one'], 1, self.context)
        for _ in range(3):
            with self.assertRaisesRegex(ValueError, 'unknown or unsupported'):
                self.provider.evaluate(self.candidate, ['missing'], 1, self.context)
        # The input fits, but adding both reserved files takes it over the limit.
        with patch('orbit_evals.protocol.MAX_SOURCE_FILES', 3):
            with self.assertRaisesRegex(ValueError, 'file limit'):
                self.provider.evaluate(*args)
        write = os.write
        with patch('orbit_rsi._binding.os.write', side_effect=lambda fd, data: write(fd, data[:1])):
            with self.assertRaisesRegex(OSError, 'short write'):
                self.provider.evaluate(*args)
        self.assertFalse(list(artifacts.iterdir()))
        self.assertEqual(self.provider.client.submissions, 0)
        self.provider.evaluate(*args)
        source, = artifacts.glob('orbit-source-*')
        self.assertEqual((source / 'candidate/agent.py').read_bytes(), (self.source / 'agent.py').read_bytes())

    def test_failed_source_preparation_keeps_replaced_files(self):
        def reject(path):
            if Path(path) == self.source:
                return source_digest(path)
            target = Path(path) / '_orbit_harnessgrad_config.json'
            target.rename(target.with_suffix('.old'))
            target.write_text('replacement')
            raise ValueError('fixture rejection')

        with patch.object(harnessgrad, 'source_digest', side_effect=reject):
            with self.assertRaisesRegex(ValueError, 'fixture rejection'):
                self.provider.evaluate(self.candidate, ['one'], 1, self.context)
        source, = Path(self.context['artifacts_dir']).glob('orbit-source-*')
        self.assertEqual((source / 'candidate/_orbit_harnessgrad_config.json').read_text(), 'replacement')

    def test_uncertain_submission_keeps_source_for_recovery(self):
        args = (self.candidate, ['one'], 1, self.context)
        client = self.provider.client
        submit = client.evaluate
        def uncertain(*args, **kwargs):
            submit(*args, **kwargs)
            raise EvaluationError('submission uncertain')

        with patch.object(client, 'evaluate', side_effect=uncertain):
            with self.assertRaisesRegex(EvaluationError, 'submission uncertain'):
                self.provider.evaluate(*args)
        frozen = client.body['methods'][0]['candidate']
        self.assertEqual(source_digest(frozen['source']), frozen['digest'])
        self.provider.evaluate(*args)
        self.assertEqual((client.submissions, client.resumes), (1, 1))

    def test_effective_agent_settings_cannot_be_silently_overridden(self):
        self.provider.options['env'] = {'HG_AGENT_MODEL': 'different-model'}
        with self.assertRaisesRegex(ValueError, 'conflicts with effective'):
            self.provider.evaluate(self.candidate, ['one'], 1, self.context)

    def test_literal_credentials_are_rejected(self):
        self.provider.options['env'] = {'HG_AGENT_API_KEY': 'synthetic-secret'}
        with self.assertRaisesRegex(ValueError, 'credential references'):
            self.provider.evaluate(self.candidate, ['one'], 1, self.context)

    def test_native_worker_count_does_not_claim_orbit_concurrency(self):
        self.context['jobs'] = 4
        with self.assertRaisesRegex(ValueError, 'native worker limit'):
            self.provider.evaluate(self.candidate, ['one'], 1, self.context)

    def test_explicit_unset_agent_setting_cannot_be_overridden(self):
        self.candidate['configuration']['env']['HG_AGENT_MODEL'] = None
        self.provider.options['env'] = {'HG_AGENT_MODEL': 'worker-default'}
        with self.assertRaisesRegex(ValueError, 'conflicts with effective'):
            self.provider.evaluate(self.candidate, ['one'], 1, self.context)

    def test_literal_candidate_credentials_never_enter_the_snapshot(self):
        self.candidate['configuration']['env']['HG_AGENT_API_KEY'] = 'synthetic-literal-secret'
        with self.assertRaisesRegex(ValueError, 'credential references'):
            self.provider.evaluate(self.candidate, ['one'], 1, self.context)
        self.assertFalse(list(Path(self.context['artifacts_dir']).iterdir()))

    def test_candidate_cannot_supply_the_reserved_configuration(self):
        (self.source / '_orbit_harnessgrad_config.json').write_text('{}')
        with self.assertRaisesRegex(ValueError, 'reserved Orbit shim filename'):
            self.provider.evaluate(self.candidate, ['one'], 1, self.context)
        self.assertFalse(list(Path(self.context['artifacts_dir']).iterdir()))

    def _configured_shim(self, assertion, worker_environment):
        (self.source / 'agent.py').write_text('import os\n' + assertion + '\n')
        execution = self.provider._candidate(self.candidate, self.context)
        frozen = Path(execution['source'])
        workdir = self.root / 'configured-work'
        workdir.mkdir()
        request = self.root / 'configured-task.json'
        output = self.root / 'configured-output'
        request.write_text(json.dumps({'schema': 'orbit.candidate/1', 'task_id': 'one',
            'instruction': 'Public instruction', 'input': {'kind': 'workspace'}, 'workdir': str(workdir)}))
        environment = {name: value for name, value in os.environ.items() if not name.startswith('HG_AGENT_')}
        environment.update(worker_environment)
        environment.update(ORBIT_CANDIDATE_TASK=str(request), ORBIT_OUTPUT=str(output))
        result = subprocess.run([sys.executable, str(frozen / '_orbit_harnessgrad.py')],
            env=environment, capture_output=True, text=True)
        return result, (frozen / '_orbit_harnessgrad_config.json').read_text()

    def test_shim_removes_unset_and_undeclared_worker_agent_defaults(self):
        self.candidate['configuration'] = {'env': {'HG_AGENT_MODEL': None, 'HG_AGENT_BACKEND': 'mock'},
                                            'credential_env': {}}
        result, text = self._configured_shim(
            "assert 'HG_AGENT_MODEL' not in os.environ\n"
            "assert 'HG_AGENT_IMAGE_ONLY' not in os.environ\n"
            "assert 'HG_AGENT_API_KEY' not in os.environ\n"
            "assert os.environ['HG_AGENT_BACKEND'] == 'mock'\n"
            "assert os.environ['ORBIT_OUTPUT'].endswith('configured-output')",
            {'HG_AGENT_MODEL': 'image-model', 'HG_AGENT_IMAGE_ONLY': 'image-value',
             'HG_AGENT_API_KEY': 'synthetic-image-secret'})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIsNone(json.loads(text)['env']['HG_AGENT_MODEL'])
        self.assertNotIn('synthetic-image-secret', text)

    def test_shim_restores_parent_model_and_explicit_credential_reference(self):
        result, text = self._configured_shim(
            "assert os.environ['HG_AGENT_MODEL'] == 'effective-model'\n"
            "assert os.environ['HG_AGENT_API_KEY'] == 'synthetic-reference-secret'\n"
            "assert 'HG_AGENT_IMAGE_ONLY' not in os.environ",
            {'HG_AGENT_MODEL': 'image-model', 'HG_AGENT_IMAGE_ONLY': 'image-value',
             'HG_AGENT_API_KEY': 'synthetic-reference-secret'})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(text)['credential_env'], {'HG_AGENT_API_KEY': 'HG_AGENT_API_KEY'})
        self.assertNotIn('synthetic-reference-secret', text)

    def test_missing_credential_reference_fails_before_candidate_execution(self):
        result, text = self._configured_shim("raise AssertionError('candidate must not execute')", {})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('credential reference is unavailable', result.stderr)
        self.assertNotIn('candidate must not execute', result.stderr)

    def test_cancel_drains_client(self):
        self.provider.cancel()
        self.provider.close()
        self.assertEqual(self.provider.client.closed, 2)

    def test_solve_shim_only_calls_the_candidate_entrypoint(self):
        shim = Path(harnessgrad.__file__).with_name('candidate.py')
        shutil.copyfile(shim, self.source / '_orbit_harnessgrad.py')
        (self.source / '_orbit_harnessgrad_config.json').write_text(json.dumps({
            'schema': 'orbit.harnessgrad-configuration/1', 'env': {}, 'credential_env': {}}))
        (self.source / 'agent.py').write_text('''import argparse, json, os
from pathlib import Path
p=argparse.ArgumentParser(); p.add_argument('--task'); p.add_argument('--workdir'); a=p.parse_args()
task=json.loads(Path(a.task).read_text())
assert task['goal']=='Public instruction'; assert task['task_id']=='one'
assert task['input']['kind']=='text'
assert Path(os.environ['HARNESSGRAD_STATE']).is_dir()
Path(os.environ['ORBIT_OUTPUT'],'answers.json').write_text(json.dumps({'one':'alpha'}))
Path(a.workdir,'trace.jsonl').write_text('{"event":"candidate"}\\n')
''')
        workdir, output = self.root / 'work', self.root / 'outputs'
        workdir.mkdir()
        request = self.root / 'request.json'
        request.write_text(json.dumps({'schema': 'orbit.candidate/1', 'task_id': 'one',
            'instruction': 'Public instruction', 'input': {'kind': 'text', 'questions': [{'id': 'one', 'prompt': 'x'}]},
            'workdir': str(workdir)}))
        result = subprocess.run([sys.executable, str(self.source / '_orbit_harnessgrad.py')],
            env={**os.environ, 'ORBIT_CANDIDATE_TASK': str(request), 'ORBIT_OUTPUT': str(output)},
            capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads((output / 'answers.json').read_text()), {'one': 'alpha'})
        self.assertIn('candidate', (output / 'candidate-trace.jsonl').read_text())


if __name__ == '__main__':
    unittest.main()
