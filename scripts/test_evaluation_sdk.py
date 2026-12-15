"""Explicit CLI doubles for identity, result integrity and failure isolation."""
import copy
import asyncio
import hashlib
import json
import os
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'packages/orbit/assets/python'))
from orbit_evals import EvaluationClient, EvaluationConflict, EvaluationError, EvaluationRejected, source_digest, snapshot
from orbit_evals import evaluation_request, evaluation_samples
from orbit_evals.protocol import encode
import orbit_evals.protocol as protocol


class FakeCLI(EvaluationClient):
    def __init__(self, directory):
        super().__init__(work_root=directory)
        self.jobs = {}
        self.calls = []
        self.reject = self.uncertain = self.bad_recovery = False
        self.detail = None
        self.report = None
        self.report_delay = 0

    def _call(self, *args, payload=None, **kwargs):
        self.calls.append(args)
        if args[:2] == ('bench','submit'):
            body=json.loads(payload)
            folder=args[args.index('--folder')+1]
            digest='sha256:'+hashlib.sha256(encode({'body':body,'folder':folder})).hexdigest()
            if '--plan' in args:
                result={'body':body,'folder':folder,'payloadDigest':digest}
            else:
                if self.reject:
                    raise EvaluationRejected('conflicting request')
                identity=args[args.index('--request-id')+1]
                result={'id':'job-1','state':'done','spec':body,'submission':{'requestId':identity,'payloadDigest':digest}}
                self.jobs.setdefault(identity,result)
                if self.uncertain:
                    if self.bad_recovery:
                        self.jobs[identity]['submission']['payloadDigest']='sha256:'+'a'*64
                    raise EvaluationError('lost acknowledgement')
                result=self.jobs[identity]
        elif args[:2] == ('bench','submission'):
            result={'job':self.jobs.get(args[2])}
        elif args[:2] in (('bench','wait'), ('bench','show')):
            result=copy.deepcopy(self.detail)
            result['job']=next(iter(self.jobs.values()))
        elif args[:2] == ('bench','report'):
            if "--latest" in args:
                result=None if self.report is False else self.report
            else:
                result=[] if self.report is False else [self.report]
        elif args[0]=='artifacts':
            result={'files':[{'path':'result.json','bytes':12}],'truncated':False}
        elif args[:2] == ('bench','cancel'):
            result={}
        else:
            raise AssertionError(args)
        return subprocess.CompletedProcess(args,0,json.dumps(result),'')


class EvaluationTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name)
        self.client=FakeCLI(self.root/'work')
        self.body={'benchmark':'control','tasks':['one'],'seeds':1,'methods':[{'name':'candidate','agent':'external','candidate':{'env':{'MODEL':'A'}}}]}

    def test_static_integration_discovery(self):
        rows = [{"id": "libero", "integrations": [{"id": "vla-eval", "suites": ["Spatial"]}]}]
        reply = subprocess.CompletedProcess([], 0, json.dumps({"supported": rows, "entries": []}))
        with patch.object(self.client, "_read", return_value=reply) as read:
            self.assertEqual(self.client.integrations("libero", integration="vla-eval"), rows)
            read.assert_called_once_with("bench", "catalog", "libero", "--integration", "vla-eval", "--static", "--json")

    def ready(self):
        self.client.detail={'trials':[{'id':'job-1.00001','method':'candidate','state':'done','task':'one','seed':1,'solveRunId':'run-s','verifyRunId':'run-v','outcome':{'execution':'succeeded','evaluation':'valid','cleanup':'done','score':0,'maxScore':1}}]}
        entries=[{'trial':'job-1.00001','task':'one','seed':1,'solveRunId':'run-s','verifyRunId':'run-v','evaluation':'valid','value':0}]
        self.client.report={'jobId':'job-1','revision':1,'metric':'score','official':{'name':'control','unit':'task','errors':'exclude'},'methods':[{'method':'candidate','official':{'value':0,'partial':False},'missing':0,'invalid':0,'unknown':0,'entries':entries}]}
        return self.client.submit(self.client.prepare(self.body))

    def test_preparation_plan_is_read_only(self):
        with patch.object(self.client, "_read") as read:
            read.return_value.stdout = '{"family":"miniwob","mode":"import"}'
            preview = self.client.preparation_plan("miniwob", integration="cua-lite",
                                                   registration_file="/tmp/fixture.json")
            self.assertEqual(preview["mode"], "import")
            read.assert_called_once_with("bench", "prepare", "miniwob", "--plan", "--json",
                                         "--integration", "cua-lite", "--registration-file", "/tmp/fixture.json")

    def test_declared_content_pin_requires_support_before_submission(self):
        catalog = {"benchmarkDigest": "sha256:" + "b"*64, "tasks": [{"id": "one"}],
                   "benchmarkContentDigest": "sha256:" + "c"*64}
        body = evaluation_request("demo", {"name": "h0", "agent": "demo"}, ["one"], catalog=catalog)
        self.assertEqual(body["expectedBenchmarkContentDigest"], catalog["benchmarkContentDigest"])
        with self.assertRaisesRegex(EvaluationError, "benchmark content"):
            self.client.prepare(body)
        self.assertEqual(self.client.jobs, {})

    def test_generic_harness_and_ordered_selection(self):
        catalog = {"benchmarkDigest": "sha256:" + "b"*64, "tasks": [{"id": "a"}, {"id": "b"}]}
        method = {"name": "h1", "agent": "custom", "auth": "demo"}
        parent = {"job": "old", "method": "h0", "identity": "sha256:" + "c"*64}
        saved = {"methods": [method], "expectedIdentities": {"h1": "sha256:" + "a"*64}}
        body = evaluation_request("example", saved, ["b", "a"], catalog=catalog, repetitions=2, parent=parent)
        self.assertEqual(body["lineage"]["h1"]["parentRef"], parent)
        self.assertEqual(body["expectedIdentities"], saved["expectedIdentities"])
        self.assertEqual(body["tasks"], ["b", "a"])
        self.assertEqual(body["seeds"], 2)
        self.assertEqual(body["expectedBenchmarkDigest"], catalog["benchmarkDigest"])
        with self.assertRaisesRegex(ValueError, "different Agent"):
            evaluation_request("example", method, ["a"], catalog={**catalog, "checkedMethod":"other"})
        for tasks in ([], ["a", "a"], ["z"], "a"):
            with self.assertRaises(ValueError):
                evaluation_request("example", method, tasks, catalog=catalog)
        with self.assertRaisesRegex(EvaluationRejected, "upgrade the CLI"):
            self.client.prepare(body)
        self.assertEqual(self.client.jobs, {})

    def test_feedback_references_are_bound_to_the_report(self):
        result = self.client.wait(self.ready())
        result["job"]["benchmarkContent"] = {"digest": "sha256:" + "c" * 64}
        result["trials"][0]["verification"] = {"by": "orbit", "environment": "separate"}
        row, = evaluation_samples(result)
        self.assertEqual(row["benchmarkContentDigest"], result["job"]["benchmarkContent"]["digest"])
        self.assertEqual(row["verification"], result["trials"][0]["verification"])
        self.assertEqual((row["reportRevision"], row["value"], row["seed"]), (1, 0, 1))
        self.assertEqual([a["run_id"] for a in row["artifacts"]], ["run-s", "run-v"])
        result["trials"][0]["solveRunId"] = "other"
        with self.assertRaisesRegex(EvaluationError, "adopted trial"):
            evaluation_samples(result)

    def test_rejected_submission_never_recovers_old_result(self):
        ticket=self.ready()
        self.client.reject=True
        self.client.calls=[]
        with self.assertRaises(EvaluationRejected): self.client.submit(ticket)
        self.assertFalse(any(c[:2]==('bench','submission') for c in self.client.calls))

    def test_uncertain_ack_recovers_matching_full_submission(self):
        ticket=self.client.prepare(self.body)
        self.client.uncertain=True
        self.assertEqual(self.client.submit(ticket),ticket)

    def test_uncertain_ack_does_not_recover_different_configuration(self):
        ticket=self.client.prepare(self.body)
        self.client.uncertain=self.client.bad_recovery=True
        with self.assertRaises(EvaluationConflict): self.client.submit(ticket)

    def test_same_request_id_changed_environment_is_conflict(self):
        first=self.ready()
        self.body['methods'][0]['candidate']['env']['MODEL']='B'
        other=self.client.prepare(self.body,request_id=first.read()['request_id'])
        with self.assertRaises(EvaluationConflict): self.client.submit(other)

    def test_mutated_ticket_is_rejected(self):
        ticket=self.client.prepare(self.body)
        data=ticket.read(); data['body']['seeds']=3
        ticket.path.write_text(json.dumps(data))
        with self.assertRaises(EvaluationConflict): self.client.submit(ticket)

    def test_zero_is_valid_and_official_report_is_preserved(self):
        result=self.client.wait(self.ready())
        self.assertEqual(result['report'],self.client.report)
        self.assertTrue(result['cleanup']['complete'])
        self.assertEqual(len(result['artifacts']),2)

    def test_temporary_artifact_read_failure_recovers_same_completed_job(self):
        ticket=self.ready(); call=self.client._call; failed=[]
        def transport(*args, **kwargs):
            if args[0]=='artifacts' and not failed:
                failed.append(args); raise EvaluationError('read timed out',retryable=True)
            return call(*args,**kwargs)
        self.client.calls=[]
        with patch.object(self.client,'_call',side_effect=transport), patch('orbit_evals.client.time.sleep'):
            result=self.client.wait(ticket)
        self.assertEqual(result['job']['id'],'job-1')
        self.assertEqual(result['report'],self.client.report)
        self.assertTrue(result['cleanup']['complete'])
        self.assertFalse(any(c[:2]==('bench','cancel') or
                             c[:2]==('bench','submit') and '--plan' not in c
                             for c in self.client.calls))

    def test_read_retry_is_bounded_and_explicit_rejections_are_not_retried(self):
        for error,attempts in [(EvaluationError('timeout',retryable=True),3),
                               (EvaluationConflict('conflict'),1),
                               (EvaluationError('invalid response'),1)]:
            with self.subTest(error=type(error).__name__), \
                 patch.object(self.client,'_call',side_effect=error) as call, \
                 patch('orbit_evals.client.time.sleep'):
                with self.assertRaises(EvaluationError): self.client.read_artifact('retained-run','result.json')
                self.assertEqual(call.call_count,attempts)
                self.assertTrue(all(c.args==('artifact','retained-run','result.json') for c in call.call_args_list))

    def test_cli_read_transport_errors_remain_distinct_from_definite_rejections(self):
        client=EvaluationClient(work_root=self.root/'transport')
        for payload,stderr,retryable in [({},'orbit: The operation was aborted due to timeout',True),
                ({'error':{'kind':'rejected','status':503,'message':'unavailable'}},'',True),
                ({'error':{'kind':'rejected','status':409,'message':'conflict'}},'',False),
                ({'error':{'kind':'rejected','status':409,'message':'fetch failed'}},'',False),
                ({'error':{'kind':'rejected','status':401,'message':'unauthorized'}},'',False),
                ({'error':{'kind':'rejected','status':401,'message':'The operation was aborted due to timeout'}},'',False),
                ({'error':{'kind':'rejected','status':404,'message':'missing'}},'',False)]:
            result=subprocess.CompletedProcess([],1,json.dumps(payload),stderr)
            with self.subTest(payload=payload), patch('orbit_evals.client.subprocess.run',return_value=result):
                with self.assertRaises(EvaluationError) as error: client._call('artifacts','retained-run','--json')
                self.assertEqual(error.exception.retryable,retryable)
                self.assertEqual(isinstance(error.exception,EvaluationRejected),not retryable)

    def test_temporary_submission_error_is_not_blindly_retried(self):
        ticket=self.client.prepare(self.body);call=self.client._call; submissions=[]
        def transport(*args, **kwargs):
            if args[:2]==('bench','submit') and '--request-id' in args:
                submissions.append(args);raise EvaluationError('write timeout',retryable=True)
            return call(*args,**kwargs)
        with patch.object(self.client,'_call',side_effect=transport):
            with self.assertRaisesRegex(EvaluationError,'uncertain'):self.client.submit(ticket)
        self.assertEqual(len(submissions),1)

    def test_invalid_grader_does_not_become_zero(self):
        ticket=self.ready()
        self.client.detail['trials'][0]['outcome']['evaluation']='invalid'
        with self.assertRaises(EvaluationError) as error: self.client.wait(ticket)
        self.assertIsNotNone(error.exception.detail)

    def test_cleanup_must_be_confirmed(self):
        ticket=self.ready()
        self.client.detail['trials'][0]['outcome']['cleanup']='pending'
        with self.assertRaisesRegex(EvaluationError,'cleanup'): self.client.wait(ticket)
        self.assertTrue(self.client._pending)

    def test_missing_official_aggregate_is_not_invented(self):
        ticket=self.ready(); self.client.report['official']=None
        with self.assertRaisesRegex(EvaluationError,'official'): self.client.wait(ticket)

    def test_older_report_never_stands_for_newer_results(self):
        ticket=self.ready()
        # The trial was rescored (verify-2) but only the report of verify-1 is saved.
        self.client.report['methods'][0]['entries'][0]['verifyRunId']='run-v-old'
        with self.assertRaisesRegex(EvaluationError,'not published yet') as caught: self.client.wait(ticket)
        self.assertTrue(caught.exception.retryable)
        self.assertNotIn(('artifacts','run-v-old','--json'), self.client.calls)

    def test_first_report_not_written_yet_is_retryable(self):
        ticket=self.ready(); self.client.report=False
        with self.assertRaisesRegex(EvaluationError,'no sealed evaluation report yet') as caught: self.client.wait(ticket)
        self.assertTrue(caught.exception.retryable)

    def test_publication_retries_same_ticket_without_reading_history(self):
        ticket = self.ready()
        job = next(iter(self.client.jobs.values()))
        job["reportDue"] = {"reason": "rescore"}
        self.client.calls.clear()
        def publish(_):
            self.assertFalse(any(c[:2] == ("bench", "report") for c in self.client.calls))
            job.pop("reportDue")
            self.client.detail["trials"][0]["history"] = [{}]
            self.client.report["revision"] = 2
            self.client.report["methods"][0]["entries"][0].update(attempt=1, scoring=2, cleanup="done")
        with patch("time.sleep", side_effect=publish):
            result = self.client.wait(ticket)
        self.assertEqual(result["report"]["revision"], 2)
        self.assertEqual(len(result["trials"][0]["history"]), 1)
        self.assertEqual([c for c in self.client.calls if c[:2] == ("bench", "report")],
                         [("bench", "report", "job-1", "--latest", "--json")])
        self.assertFalse(any(c[:2] == ("bench", "submit") and "--plan" not in c for c in self.client.calls))

    def test_report_requires_adopted_attempt_scoring_cleanup_and_verdict(self):
        for change in (dict(attempt=2), dict(scoring=2), dict(cleanup="pending"),
                       dict(verdict=dict(execution="succeeded", score=0, maxScore=2))):
            with self.subTest(change=change):
                self.client = FakeCLI(self.root / next(iter(change)))
                ticket = self.ready()
                self.client.report["methods"][0]["entries"][0].update(change)
                with self.assertRaisesRegex(EvaluationError, "not published yet") as caught:
                    self.client.wait(ticket)
                self.assertTrue(caught.exception.retryable)
                self.assertFalse(any(c[0] == "artifacts" for c in self.client.calls))

    def test_report_with_unconfirmed_cleanup_is_not_delivered(self):
        ticket = self.ready()
        self.client.report["deliverable"] = False
        with self.assertRaisesRegex(EvaluationError, "cleanup"):
            self.client.wait(ticket)
        self.assertFalse(any(c[0] == "artifacts" for c in self.client.calls))

    def test_legacy_cli_falls_back_only_on_unknown_latest_option(self):
        ticket = self.ready()
        original = self.client._call
        def old_cli(*args, **kwargs):
            if "--latest" in args:
                raise EvaluationError("error: unknown option '--latest'")
            return original(*args, **kwargs)
        with patch.object(self.client, "_call", side_effect=old_cli):
            self.assertEqual(self.client.wait(ticket)["report"]["revision"], 1)
        self.assertIn(("bench", "report", "job-1", "--json"), self.client.calls)

    def test_report_entries_must_be_exactly_this_jobs_trials(self):
        extra={'trial':'job-1.00002','task':'two','seed':1,'solveRunId':'run-x','verifyRunId':'run-y','evaluation':'valid','value':100}
        cases={
            'twice': (lambda m: m['entries'].append(dict(m['entries'][0])), 'twice'),
            'outside': (lambda m: m['entries'].append(extra), 'outside its method'),
            'another sample': (lambda m: m['entries'][0].update(task='two'), 'another sample'),
        }
        for name,(change,message) in cases.items():
            with self.subTest(name):
                self.client=FakeCLI(self.root/name)
                ticket=self.ready(); change(self.client.report['methods'][0])
                with self.assertRaisesRegex(EvaluationError,message) as caught: self.client.wait(ticket)
                self.assertFalse(caught.exception.retryable)
                self.assertFalse(any(c[0]=='artifacts' for c in self.client.calls))
        with self.subTest('wrong method group'):
            self.client=FakeCLI(self.root/'group')
            ticket=self.ready(); self.client.detail['trials'][0]['method']='baseline'
            with self.assertRaisesRegex(EvaluationError,'outside its method'): self.client.wait(ticket)
            self.assertFalse(any(c[0]=='artifacts' for c in self.client.calls))

    def test_a_verdict_judged_again_waits_for_its_report(self):
        stale={
            'score changed in place': lambda: self.client.detail['trials'][0]['outcome'].update(score=1),
            'report still invalid': lambda: self.client.report['methods'][0]['entries'][0].update(evaluation='invalid',value=None),
        }
        for name,change in stale.items():
            with self.subTest(name):
                self.client=FakeCLI(self.root/name)
                ticket=self.ready(); change()
                with self.assertRaisesRegex(EvaluationError,'not published yet') as caught: self.client.wait(ticket)
                self.assertTrue(caught.exception.retryable)
                self.assertFalse(any(c[0]=='artifacts' for c in self.client.calls))

    def test_evidence_follows_the_report(self):
        ticket=self.ready()
        result=self.client.wait(ticket)
        self.assertEqual([(a['run_id'],a['phase']) for a in result['artifacts']], [('run-s','solve'),('run-v','verify')])

    def test_partial_report_is_not_valid_fitness(self):
        ticket=self.ready(); self.client.report['methods'][0]['official']['partial']=True
        with self.assertRaisesRegex(EvaluationError,'incomplete'): self.client.wait(ticket)

    def test_cancel_waits_for_cleanup(self):
        ticket=self.ready(); self.client.cancel(ticket)
        self.assertFalse(self.client._pending)
        self.assertIn(('bench','cancel','job-1'),self.client.calls)
        self.assertIn(('bench','wait','job-1','--json'),self.client.calls)

    def test_new_client_can_cancel_a_retained_ticket(self):
        ticket = self.ready()
        resumed = FakeCLI(self.root/'resumed')
        resumed.jobs, resumed.detail = self.client.jobs, self.client.detail
        resumed.cancel(ticket)
        self.assertIn(('bench', 'cancel', 'job-1'), resumed.calls)
        self.assertIn(('bench', 'wait', 'job-1', '--json'), resumed.calls)

    def test_retained_ticket_cannot_cancel_a_conflicting_submission(self):
        ticket = self.ready()
        resumed = FakeCLI(self.root/'resumed')
        resumed.jobs, resumed.detail = copy.deepcopy(self.client.jobs), self.client.detail
        resumed.jobs[ticket.read()['request_id']]['submission']['payloadDigest'] = 'sha256:'+'f'*64
        with self.assertRaises(EvaluationConflict): resumed.cancel(ticket)
        self.assertFalse(any(call[:2] == ('bench', 'cancel') for call in resumed.calls))

    def test_unknown_submission_cannot_report_successful_cancellation(self):
        ticket = self.client.prepare(self.body)
        with self.assertRaisesRegex(EvaluationError, 'uncertain'): self.client.cancel(ticket)

    def test_rejected_evaluation_does_not_cancel_a_previous_job(self):
        first = self.ready()
        self.body['methods'][0]['candidate']['env']['MODEL'] = 'changed'
        with self.assertRaises(EvaluationConflict):
            self.client.evaluate(self.body, request_id=first.read()['request_id'])
        self.assertFalse(any(call[:2] == ('bench', 'cancel') for call in self.client.calls))

    def test_running_detail_is_not_a_completed_evaluation(self):
        ticket = self.ready()
        self.client.jobs[ticket.read()['request_id']]['state'] = 'running'
        with self.assertRaisesRegex(EvaluationError, 'terminal'): self.client.wait(ticket)
        self.assertTrue(self.client._pending)

    def test_empty_wrong_and_non_finite_official_reports_are_rejected(self):
        for methods in ([], [{'method':'other'}], [{'method':'candidate','official':{'value':float('nan')}}], [{'method':'candidate','official':{'value':False}}]):
            with self.subTest(methods=methods):
                ticket = self.ready()
                self.client.report['methods'] = methods
                with self.assertRaises(EvaluationError): self.client.wait(ticket)

    def test_async_cancellation_during_submission_waits_for_cleanup(self):
        self.ready()
        started, released = threading.Event(), threading.Event()
        class BlockingCLI(FakeCLI):
            def _call(inner, *args, **kwargs):
                result = super()._call(*args, **kwargs)
                if args[:2] == ('bench', 'submit') and '--plan' not in args:
                    started.set()
                    if not released.wait(5):
                        raise EvaluationError('test submission was not cancelled')
                if args[:2] == ('bench', 'cancel'):
                    released.set()
                return result
        client = BlockingCLI(self.root/'async')
        client.detail, client.report = self.client.detail, self.client.report
        async def run():
            task = asyncio.create_task(client.evaluate_async(self.body))
            self.assertTrue(await asyncio.to_thread(started.wait, 5))
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await asyncio.wait_for(task, 5)
        try:
            asyncio.run(run())
        finally:
            released.set()
        self.assertFalse(client._pending)
        self.assertIn(('bench', 'cancel', 'job-1'), client.calls)
        self.assertIn(('bench', 'wait', 'job-1', '--json'), client.calls)

    def test_close_keeps_pending_identity_when_cleanup_fails(self):
        self.ready()
        original = self.client._call
        def fail(*args, **kwargs):
            if args[:2] == ('bench', 'cancel'):
                raise EvaluationError('daemon unreachable')
            return original(*args, **kwargs)
        with patch.object(self.client, '_call', side_effect=fail):
            with self.assertRaisesRegex(EvaluationError, 'cleanup not confirmed'):
                self.client.close()
        self.assertTrue(self.client._pending)

    def test_transport_failures_use_the_sdk_exception_contract(self):
        client = EvaluationClient(work_root=self.root/'real')
        for error in (FileNotFoundError('orbit'), subprocess.TimeoutExpired('orbit', 1)):
            with patch('orbit_evals.client.subprocess.run', side_effect=error):
                with self.assertRaises(EvaluationError): client._call('bench', 'submission', 'id')

    def test_cli_rejection_and_transport_errors_are_distinct(self):
        client=EvaluationClient(work_root=self.root/'real')
        for kind,exception in [('rejected',EvaluationRejected),('uncertain',EvaluationError)]:
            response=subprocess.CompletedProcess([],1,json.dumps({'error':{'kind':kind,'message':'failed'}}),'')
            with patch('orbit_evals.client.subprocess.run',return_value=response):
                with self.assertRaises(exception): client._call('bench','submit')

    def test_snapshot_freezes_all_candidate_files(self):
        source=self.root/'source'; source.mkdir()
        (source/'agent.py').write_text('pass\n')
        (source/'prompt.txt').write_text('word alpha')
        destination,digest=snapshot(source,self.root/'frozen')
        (source/'prompt.txt').write_text('word beta')
        self.assertEqual(source_digest(destination),digest)
        self.assertNotEqual(source_digest(source),digest)

    def test_snapshot_rejects_symlinks(self):
        source=self.root/'source'; source.mkdir()
        (source/'secret-link').symlink_to('/etc/passwd')
        with self.assertRaisesRegex(ValueError,'symlink'): source_digest(source)


class SourceIdentityTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.source = self.root/'source'; self.source.mkdir()
        (self.source/'main.py').write_text('pass\n')

    def ts_digest(self):
        node = shutil.which('node')
        if not node:
            self.skipTest('Node unavailable for Python/TypeScript source identity comparison')
        module = Path(__file__).resolve().parents[1]/'packages/orbit/src/lib/candidate.ts'
        script = "import {inspectCandidate} from " + json.dumps(module.as_uri()) + ";try{console.log(inspectCandidate(process.argv[1]))}catch(e){console.error(e.message);process.exitCode=1}"
        return subprocess.run([node, '--input-type=module', '-e', script, str(self.source)], text=True, capture_output=True)

    def test_unicode_and_ignored_paths_match_typescript(self):
        for name in ('中文.txt', '\U00010000.py', '\ue000.py', '.pyc'):
            (self.source/name).write_text('内容 𝄞')
        for name in ('.git', '__pycache__', 'generated.pyc'):
            (self.source/name).mkdir()
            (self.source/name/'ignored').write_text('ignored')
        result = self.ts_digest()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), source_digest(self.source))

    def test_depth_and_entry_bounds_match_typescript(self):
        current = self.source
        for _ in range(protocol.MAX_SOURCE_DEPTH + 1):
            current = current/'d'; current.mkdir()
        with self.assertRaisesRegex(ValueError, 'depth limit'): source_digest(self.source)
        self.assertNotEqual(self.ts_digest().returncode, 0)
        shutil.rmtree(self.source); self.source.mkdir()
        for name in ('one', 'two', 'three'):
            (self.source/name).write_text(name)
        with patch.object(protocol, 'MAX_SOURCE_ENTRIES', 2):
            with self.assertRaisesRegex(ValueError, 'entry limit'): source_digest(self.source)

    def test_root_symlink_and_hardlinks_are_rejected(self):
        link = self.root/'alias'; link.symlink_to(self.source, target_is_directory=True)
        with self.assertRaisesRegex(ValueError, 'symlink'): source_digest(link)
        os.link(self.source/'main.py', self.source/'hard.py')
        with self.assertRaisesRegex(ValueError, 'hard link'): source_digest(self.source)
        self.assertNotEqual(self.ts_digest().returncode, 0)

    def test_empty_sources_are_rejected_on_both_sides(self):
        (self.source/'main.py').unlink()
        with self.assertRaisesRegex(ValueError, 'empty'): source_digest(self.source)
        self.assertNotEqual(self.ts_digest().returncode, 0)

    def test_file_and_byte_limits_match_typescript(self):
        for index in range(protocol.MAX_SOURCE_FILES):
            (self.source/f'file-{index}').write_bytes(b'')
        with self.assertRaisesRegex(ValueError, 'file limit'): source_digest(self.source)
        self.assertNotEqual(self.ts_digest().returncode, 0)
        shutil.rmtree(self.source); self.source.mkdir()
        with (self.source/'large').open('wb') as file:
            file.truncate(protocol.MAX_SOURCE_BYTES+1)
        with self.assertRaisesRegex(ValueError, 'byte limit'): source_digest(self.source)
        self.assertNotEqual(self.ts_digest().returncode, 0)

    def test_failed_snapshot_removes_only_its_own_destination(self):
        original = protocol.source_digest
        def changed(path):
            if Path(path) == self.source:
                raise ValueError('candidate source changed')
            return original(path)
        destination = self.root/'snapshot'
        with patch('orbit_evals.protocol.source_digest', side_effect=changed):
            with self.assertRaisesRegex(ValueError, 'changed'): snapshot(self.source, destination)
        self.assertFalse(destination.exists())
        destination.mkdir(); (destination/'keep').write_text('existing')
        with self.assertRaises(FileExistsError): snapshot(self.source, destination)
        self.assertEqual((destination/'keep').read_text(), 'existing')


if __name__=='__main__': unittest.main()
