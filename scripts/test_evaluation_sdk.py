"""Explicit CLI doubles for identity, result integrity and failure isolation."""
import copy
import asyncio
from concurrent.futures import ThreadPoolExecutor
import errno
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
from orbit_evals import EvaluationClient, EvaluationConflict, EvaluationError, EvaluationRejected, Ticket, source_digest, snapshot
from orbit_evals import (EvaluationResult, evaluation_metric, evaluation_request, evaluation_samples,
                         feedback_samples)
from orbit_evals.protocol import encode
import orbit_evals.protocol as protocol


def _submits_job(args):
    return args[:2] == ("bench", "submit") and "--plan" not in args and "--check" not in args


class FakeCLI(EvaluationClient):
    def __init__(self, directory, *, on_timing=None):
        super().__init__(work_root=directory, on_timing=on_timing)
        self.jobs = {}
        self.calls = []
        self.reject = self.uncertain = self.bad_recovery = False
        self.detail = None
        self.report = None
        self.reports = None
        self.report_delay = 0
        self.wait_status = 0
        self.evidence_unsupported = False
        self.trajectory_status = 'available'
        self.trajectory_pinned = True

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
                if not body.get('tasks') and not body.get('samplePlan'):
                    body['tasks'] = ['one']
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
            result={} if '--job-only' in args else copy.deepcopy(self.detail)
            result['job']=next(iter(self.jobs.values()))
        elif args[:2] == ('bench','report'):
            reports=[] if self.report is False else (self.reports or [self.report])
            if "--latest" in args:
                result=reports[-1] if reports else None
            elif "--revision" in args:
                wanted=int(args[args.index("--revision")+1])
                result=next((r for r in reports if r['revision']==wanted),None)
            else:
                result=reports
        elif args[0]=='artifacts':
            result={'files':[{'path':'result.json','bytes':12}],'truncated':False}
        elif args[:2] == ('evidence','query'):
            result=self.evidence_page(json.loads(payload))
        elif args[:2] == ('trajectory','export'):
            result={'out':args[args.index('--out')+1],'manifest':'manifest.json','runs':1,'files':2}
        elif args[:2] == ('bench','cancel'):
            result={}
        else:
            raise AssertionError(args)
        status = self.wait_status if args[:2] == ('bench', 'wait') else 0
        return subprocess.CompletedProcess(args,status,json.dumps(result),'')


    def evidence_page(self, body):
        """The daemon's page over the stored report: samples in report order, offset cursors."""
        if self.evidence_unsupported:
            raise EvaluationRejected('not found')
        reports=self.reports or [self.report]
        report=next(r for r in reports if r['revision']==body.get('reportRevision',reports[-1]['revision']))
        rows=[(m['method'],e) for m in report['methods'] for e in m['entries']]
        selected=[(i,m,e) for i,(m,e) in enumerate(rows)
                  if (not body.get('tasks') or e['task'] in body['tasks'])
                  and (not body.get('methods') or m in body['methods'])]
        start=int(body.get('cursor') or 0); limit=body.get('limit',100)
        page=selected[start:start+limit]
        samples=[]
        for i,m,e in page:
            evidence={}
            if 'artifacts' in body.get('include',[]):
                evidence['artifacts']={'status':'available','runs':[
                    {'run':run,'phase':phase,'files':[{'path':'result.json','bytes':12}],'truncated':False}
                    for run,phase in ((e.get('solveRunId'),'solve'),(e.get('verifyRunId'),'verify')) if run]}
            if 'agent_trajectory' in body.get('include',[]):
                evidence['agent_trajectory']={'status':self.trajectory_status,'run':e.get('solveRunId'),
                    'pinned':self.trajectory_pinned,'shared':False,
                    **({'content':{'steps':[{'step_id':1}]}} if body.get('content') and self.trajectory_status=='available' else {})}
            if 'verification' in body.get('include',[]):
                evidence['verification']={'status':'available','verdict':e.get('verdict'),'by':'orbit','environment':'separate'}
            samples.append({'position':i,'method':m,'trial':e['trial'],'task':e['task'],'sample':e.get('sample',''),
                            **{k:e[k] for k in ('seed','sampleRef','attempt','scoring','cleanup','failure') if k in e},
                            'evaluation':e['evaluation'],'value':e['value'],'verdict':e.get('verdict'),
                            'outcome':'fail','solveRunId':e.get('solveRunId'),
                            'verifyRunId':e.get('verifyRunId'),'evidence':evidence})
        more=start+limit<len(selected)
        return {'job':report['jobId'],'reportRevision':report['revision'],'metric':report['metric'],
                'counts':{'planned':len(rows),'matched':len(selected),'excluded':{}},
                'samples':samples,'nextCursor':str(start+limit) if more else None}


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

    def fixture(self):
        self.client.detail={'trials':[{'id':'job-1.00001','method':'candidate','state':'done','task':'one','seed':1,'solveRunId':'run-s','verifyRunId':'run-v','outcome':{'execution':'succeeded','evaluation':'valid','cleanup':'done','score':0,'maxScore':1}}]}
        entries=[{'trial':'job-1.00001','task':'one','seed':1,'solveRunId':'run-s','verifyRunId':'run-v','evaluation':'valid','value':0}]
        self.client.report={'jobId':'job-1','revision':1,'metric':'score','official':{'name':'control','unit':'task','errors':'exclude'},'methods':[{'method':'candidate','official':{'value':0,'partial':False},'missing':0,'invalid':0,'unknown':0,'entries':entries}]}

    def ready(self):
        self.fixture()
        return self.client.submit(self.client.prepare(self.body))

    def test_request_id_is_checked_by_the_cli_before_saving_a_ticket(self):
        # Python UUID accepts this variant, but the CLI's submission contract rejects it.
        invalid = "12345678-1234-1234-1234-123456789abc"
        checkpoint = self.root / "checkpoint"
        original = self.client._call

        def validate(*args, **kwargs):
            if "--request-id" in args and args[args.index("--request-id") + 1] == invalid:
                self.assertIn("--plan", args)
                raise EvaluationRejected("--request-id: Invalid UUID")
            return original(*args, **kwargs)

        with patch.object(self.client, "_call", side_effect=validate):
            with self.assertRaisesRegex(EvaluationRejected, "Invalid UUID"):
                self.client.prepare(self.body, request_id=invalid.upper())
            self.assertEqual(list(self.client.work_root.iterdir()), [])
            with self.assertRaisesRegex(EvaluationRejected, "Invalid UUID"):
                self.client.evaluate(self.body, request_id=invalid, checkpoint=checkpoint)
            self.assertFalse((checkpoint / "ticket.json").exists())
            self.fixture()
            self.client.evaluate(self.body, checkpoint=checkpoint, prefetch=())
        self.assertEqual(len(self.client.jobs), 1)

    def test_ticket_limit_counts_the_replayed_utf8_body_after_defaults(self):
        limit = 1024 * 1024
        plan = self.client._plan

        def normalize(body, *args):
            return plan({"lineage": {}, **body}, *args)

        body = {**self.body, "options": {"text": "测"}}
        body["options"]["text"] += "x" * (limit - len(encode({**body, "lineage": {}})))
        larger = {**body, "options": {"text": body["options"]["text"] + "x"}}
        self.assertLess(len(encode(larger)), limit)
        checkpoint = self.root / "checkpoint"
        with patch.object(self.client, "_plan", side_effect=normalize):
            with self.assertRaisesRegex(EvaluationRejected, "1048577.*1048576"):
                self.client.prepare(larger)
            self.assertEqual(list(self.client.work_root.iterdir()), [])
            with self.assertRaises(EvaluationRejected):
                self.client.evaluate(larger, checkpoint=checkpoint)
            self.assertFalse((checkpoint / "ticket.json").exists())
            ticket = self.client.prepare(body, context={"extra": "outside the request"})
            self.assertEqual(len(encode(ticket.read()["body"])), limit)
            self.assertEqual(self.client.submit(ticket).read()["acknowledgement"]["job_id"], "job-1")

    def test_failed_prepare_leaves_no_tickets_and_retry_can_submit(self):
        original = self.client.prepare(self.body)
        before = original.path.read_bytes()
        for _ in range(2):
            with patch("orbit_evals.checkpoint.os.fsync", side_effect=OSError("disk full")):
                with self.assertRaisesRegex(OSError, "disk full"):
                    self.client.prepare(self.body)
        with self.assertRaises(TypeError):
            self.client.prepare(self.body, context={"invalid": object()})
        with patch("orbit_evals.client.os.open", side_effect=OSError("too many open files")):
            with self.assertRaisesRegex(OSError, "too many open files"):
                self.client.prepare(self.body)
        self.assertEqual(list(self.client.work_root.iterdir()), [original.path.parent])
        self.assertEqual(original.path.read_bytes(), before)
        self.assertEqual(self.ready().read()["acknowledgement"]["job_id"], "job-1")

    def test_failed_prepare_preserves_an_unrelated_file_and_concurrent_ticket(self):
        def conflict(tmp, target):
            target.write_text("other writer")
            raise FileExistsError()

        with patch("orbit_evals.checkpoint.os.link", side_effect=conflict):
            with self.assertRaises(FileExistsError):
                self.client.prepare(self.body)
        directory, = self.client.work_root.iterdir()
        self.assertEqual(list(directory.iterdir()), [directory / "ticket.json"])
        self.assertEqual((directory / "ticket.json").read_text(), "other writer")
        with ThreadPoolExecutor(max_workers=4) as pool:
            tickets = list(pool.map(self.client.prepare, [self.body] * 4))
        self.assertEqual(len({t.path for t in tickets}), 4)
        self.assertEqual(len({t.read()["request_id"] for t in tickets}), 4)
        self.assertTrue(all(t.path.stat().st_mode & 0o777 == 0o600 for t in tickets))

    def test_prepare_does_not_unlink_a_replaced_temporary_file(self):
        def exchange(fd):
            path = Path(f"/proc/self/fd/{fd}").resolve()
            path.unlink()
            path.write_text("replacement")

        with patch("orbit_evals.checkpoint.os.fsync", side_effect=exchange):
            with self.assertRaisesRegex(EvaluationConflict, "staging file changed"):
                self.client.prepare(self.body)
        directory, = self.client.work_root.iterdir()
        other, = directory.iterdir()
        self.assertEqual(other.read_text(), "replacement")

    def test_prepare_on_linkless_storage_syncs_exclusive_ticket_and_can_retry(self):
        unsupported = OSError(errno.EOPNOTSUPP, "no hard links")
        with patch("orbit_evals.checkpoint.os.link", side_effect=unsupported):
            with patch("orbit_evals.checkpoint.os.fsync", side_effect=[None, OSError("disk full")]):
                with self.assertRaisesRegex(OSError, "disk full"):
                    self.client.prepare(self.body)
            self.assertEqual(list(self.client.work_root.iterdir()), [])
            with patch("orbit_evals.checkpoint.os.fsync", wraps=os.fsync) as sync:
                ticket = self.client.prepare(self.body)
                self.assertEqual(sync.call_count, 2)
            self.assertEqual(ticket.read()["body"], self.body)
            self.assertEqual(ticket.path.stat().st_mode & 0o777, 0o600)
            self.assertEqual(list(ticket.path.parent.iterdir()), [ticket.path])
            self.assertEqual(self.client.submit(ticket).read()["acknowledgement"]["job_id"], "job-1")

    def test_linkless_prepare_cannot_overwrite_a_concurrent_ticket(self):
        def conflict(tmp, target):
            target.write_text("other writer")
            raise OSError(errno.EOPNOTSUPP, "no hard links")

        with patch("orbit_evals.checkpoint.os.link", side_effect=conflict):
            with self.assertRaises(FileExistsError):
                self.client.prepare(self.body)
        directory, = self.client.work_root.iterdir()
        self.assertEqual((directory / "ticket.json").read_text(), "other writer")
        with patch("orbit_evals.checkpoint.os.link", side_effect=OSError(errno.EIO, "I/O failure")):
            with self.assertRaisesRegex(OSError, "I/O failure"):
                self.client.prepare(self.body)
        self.assertEqual(list(self.client.work_root.iterdir()), [directory])

    def test_linkless_prepare_leaves_a_replaced_destination_intact(self):
        def exchange(fd):
            path = Path(f"/proc/self/fd/{fd}").resolve()
            if path.name == "ticket.json":
                path.unlink()
                path.write_text("replacement")

        with patch("orbit_evals.checkpoint.os.link", side_effect=OSError(errno.EPERM, "unsupported")), \
                patch("orbit_evals.checkpoint.os.fsync", side_effect=exchange):
            with self.assertRaisesRegex(EvaluationConflict, "staging file changed"):
                self.client.prepare(self.body)
        directory, = self.client.work_root.iterdir()
        self.assertEqual((directory / "ticket.json").read_text(), "replacement")

    def test_missing_checkpoint_is_not_created_by_resume_or_submit(self):
        missing = self.root / "absent" / "checkpoint"
        with self.assertRaisesRegex(EvaluationError, "no evaluation checkpoint"):
            self.client.resume(missing)
        with self.assertRaisesRegex(EvaluationError, "no evaluation checkpoint"):
            asyncio.run(self.client.resume_async(missing))
        with self.assertRaisesRegex(EvaluationError, "no evaluation checkpoint"):
            self.client.submit(Ticket(missing / "ticket.json"))
        self.assertFalse(missing.parent.exists())
        self.assertFalse(self.client.calls)

    def test_timeline_reads_current_job_only(self):
        timeline = {"jobId": "job-1", "runs": [{"runId": "r", "phase": "solve"}]}
        with patch.object(self.client, "_read") as read:
            read.return_value.stdout = json.dumps(timeline)
            self.assertEqual(self.client.timeline("job-1"), timeline)
            read.assert_called_once_with("bench", "timeline", "job-1", "--json")
            for bad in [None, {"jobId": "job-1"}, {**timeline, "jobId": "other"}]:
                read.return_value.stdout = json.dumps(bad)
                with self.assertRaisesRegex(EvaluationError, "invalid benchmark timeline"):
                    self.client.timeline("job-1")

    def test_timing_covers_framework_and_sdk_without_payloads_or_double_submission(self):
        events = []
        self.client = FakeCLI(self.root / "observed", on_timing=events.append)
        self.fixture()
        identity = "eaabe366-b72a-46ef-b4cd-25c906bcc66a"
        checkpoint = self.root / "checkpoint"
        with patch("time.monotonic", side_effect=[4.0, 6.5]):
            with self.client.phase("improve", request_id=identity):
                pass
        result = self.client.evaluate(self.body, context={"private": "never exported"},
                                      request_id=identity, checkpoint=checkpoint, prefetch=())
        with self.client.phase("feedback", job_id=result.job_id):
            self.assertEqual(len(result.scores), 1)
        self.assertEqual(self.client.resume(checkpoint).job_id, result.job_id)
        self.assertEqual([e["phase"] for e in events], [
            "improve", "plan", "submit", "wait", "report", "evidence", "feedback",
            "plan", "historical_report",
        ])
        self.assertEqual(events[0]["seconds"], 2.5)
        self.assertTrue(all(e["request_id"] == identity for e in events[:3]))
        self.assertTrue(all(e["job_id"] == "job-1" for e in events[2:7] + events[-1:]))
        for event in events:
            self.assertEqual(set(event), {"phase", "started_at", "seconds", "ok", "job_id", "request_id"})
            self.assertTrue(event["ok"])
            self.assertGreaterEqual(event["seconds"], 0)
            self.assertTrue(event["started_at"].endswith("+00:00"))
        self.assertNotIn("never exported", json.dumps(events))
        self.assertNotIn("MODEL", json.dumps(events))

    def test_timing_for_individual_reads_omits_paths_and_payloads(self):
        events = []
        self.client.on_timing = events.append
        with patch.object(self.client, "_read") as read:
            read.return_value.stdout = '{"private": "content"}'
            self.client.read_artifact("run-1", "private/file")
            self.client.read_trajectory("run-2")
        self.assertEqual([(e["phase"], e["run_id"]) for e in events],
                         [("artifact", "run-1"), ("trajectory", "run-2")])
        self.assertNotIn("private", json.dumps(events))

    def test_timing_is_best_effort_on_both_success_and_failure(self):
        self.fixture()
        def broken(event):
            raise OSError("observer failed")
        self.client.on_timing = broken
        self.assertTrue(self.client.evaluate(self.body)["validity"]["valid"])
        self.assertEqual(self.client.timing_errors, 5)
        with self.assertRaisesRegex(RuntimeError, "framework failed"):
            with self.client.phase("improve"):
                raise RuntimeError("framework failed")
        self.assertEqual(self.client.timing_errors, 6)
        events = []
        self.client.on_timing = events.append
        self.client.reject = True
        with self.assertRaises(EvaluationRejected):
            self.client.evaluate(self.body)
        self.assertEqual(events[-1]["phase"], "submit")
        self.assertFalse(events[-1]["ok"])
        self.assertIsNone(events[-1]["job_id"])
        self.assertNotIn("conflicting request", json.dumps(events))

    def test_preparation_plan_is_read_only(self):
        with patch.object(self.client, "_read") as read:
            read.return_value.stdout = '{"family":"miniwob","mode":"import"}'
            preview = self.client.preparation_plan("miniwob", integration="cua-lite",
                                                   registration_file="/tmp/fixture.json")
            self.assertEqual(preview["mode"], "import")
            read.assert_called_once_with("bench", "prepare", "miniwob", "--plan", "--json",
                                         "--integration", "cua-lite", "--registration-file", "/tmp/fixture.json")

    def test_experiment_config_reads_the_export(self):
        with patch.object(self.client, "_read") as read:
            read.return_value.stdout = '{"kind":"orbit.experiment","jobs":[]}'
            config = self.client.experiment_config("j1", "j2")
            self.assertEqual(config["kind"], "orbit.experiment")
            read.assert_called_once_with("bench", "export-config", "j1", "j2", "--json")

    def test_declared_content_pin_requires_support_before_submission(self):
        catalog = {"benchmarkDigest": "sha256:" + "b"*64, "tasks": [{"id": "one"}],
                   "benchmarkContentDigest": "sha256:" + "c"*64}
        body = evaluation_request("demo", {"name": "h0", "agent": "demo"}, ["one"], catalog=catalog)
        self.assertEqual(body["expectedBenchmarkContentDigest"], catalog["benchmarkContentDigest"])
        with self.assertRaisesRegex(EvaluationError, "benchmark content"):
            self.client.prepare(body)
        self.assertEqual(self.client.jobs, {})

    def test_agent_version_requires_support_and_matching_methods_before_submission(self):
        first = {"name": "one", "agent": "codex", "auth": "test", "agentVersion": "1.2.3"}
        other = {"name": "two", "agent": "codex", "auth": "test"}
        body = {**self.body, "methods": [first, other]}
        for action in (self.client.check, self.client.prepare):
            with self.assertRaisesRegex(EvaluationRejected, "agentVersion"):
                action(body)
        self.assertEqual(list(self.client.work_root.iterdir()), [])
        plan = {"folder": "", "enforcedChecks": ["bench.agentVersion"], "body": body,
                "payloadDigest": "sha256:" + "a" * 64}
        with patch.object(self.client, "_call") as cli:
            unpinned = {k: v for k, v in first.items() if k != "agentVersion"}
            for methods in ([unpinned, other], [first], [other, first],
                            [{**first, "agentVersion": "1.2.4"}, other],
                            [{**first, "agent": "custom"}, other],
                            [unpinned, {**other, "agentVersion": "1.2.3"}],
                            [first, {**other, "agentVersion": "1.2.3"}]):
                cli.return_value.stdout = json.dumps({**plan, "body": {**body, "methods": methods}})
                with self.assertRaisesRegex(EvaluationRejected, "agentVersion"):
                    self.client.prepare(body)
            cli.return_value.stdout = json.dumps({**plan, "enforcedChecks": "bench.agentVersion"})
            with self.assertRaisesRegex(EvaluationRejected, "agentVersion"):
                self.client.prepare(body)
            cli.return_value.stdout = json.dumps(plan)
            ticket = self.client.prepare(body)
            self.assertEqual(ticket.read()["body"], body)
        with self.assertRaisesRegex(EvaluationRejected, "agentVersion"):
            self.client.submit(ticket)
        self.assertTrue(all("--plan" in args for args in self.client.calls))
        self.assertEqual(self.client.jobs, {})

    def test_structure_requires_cli_enforcement_and_an_unchanged_plan(self):
        structure = {"version": 1, "planId": "full", "measurement": 0, "stage": "train",
                     "current": {"solves": 1, "separateVerifies": 0},
                     "remainingMeasurements": 0, "outgoing": {"kind": "terminal"}}
        workload = {"chain": "one", "batch": "train-0", "structure": structure,
                    "progress": {"releasedAtMs": 1, "rounds": 0, "sumMs": 0},
                    "online": {"stage": "step"}}
        body = {**self.body, "workload": workload}
        for action in (self.client.check, self.client.prepare):
            with self.assertRaisesRegex(EvaluationRejected, "scheduling structure"):
                action(body)
        plan = {"folder": "", "body": body, "enforcedChecks": ["bench.schedulingStructure"],
                "payloadDigest": "sha256:" + "a" * 64}
        with patch.object(self.client, "_call") as cli:
            for changed in (self.body, {**body, "workload": {**workload, "batch": "train-1"}},
                            {**body, "workload": {**workload, "structure": {**structure, "measurement": False}}}):
                cli.return_value.stdout = json.dumps({**plan, "body": changed})
                with self.assertRaisesRegex(EvaluationRejected, "scheduling structure"):
                    self.client.prepare(body)
            cli.return_value.stdout = json.dumps(plan)
            ticket = self.client.prepare(body)
            self.assertEqual(ticket.read()["body"], body)
        # Reconnecting after a CLI downgrade must not submit the frozen ticket.
        with self.assertRaisesRegex(EvaluationRejected, "scheduling structure"):
            self.client.submit(ticket)
        self.assertTrue(all("--plan" in args for args in self.client.calls))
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

    def test_workload_is_frozen_in_the_submission_not_the_method(self):
        catalog = {"benchmarkDigest": "sha256:" + "b"*64, "tasks": [{"id": "one"}]}
        method = {"name": "candidate", "agent": "empty"}
        hints = {"chain": "a", "batch": "b", "solveMs": 1000,
                 "progress": {"rounds": 1, "sumMs": 1200, "releasedAtMs": 100},
                 "next": {"gapMs": 0, "workMs": 300, "probability": 0.5}}
        body = evaluation_request("demo", method, ["one"], catalog=catalog, workload=hints)
        hints["next"]["gapMs"] = 99
        hints["progress"]["rounds"] = 2
        planned = self.client.prepare(body).read()["body"]
        self.assertEqual(planned["workload"]["next"]["gapMs"], 0)
        self.assertEqual(planned["workload"]["progress"]["rounds"], 1)
        self.assertEqual(planned["methods"], [method])

    def test_receipt_write_failure_keeps_the_accepted_job_recoverable(self):
        self.fixture()
        full = OSError(errno.ENOSPC, "no space for receipt")
        with patch("orbit_evals.checkpoint.os.fsync", side_effect=[None, full]):
            with self.assertRaisesRegex(EvaluationError, "accepted") as raised:
                self.client.evaluate(self.body, prefetch=())
        error = raised.exception
        self.assertNotIsInstance(error, EvaluationRejected)
        self.assertIs(error.__cause__, full)
        data = error.ticket.read()
        self.assertNotIn("acknowledgement", data)
        self.assertEqual(error.request_id, data["request_id"])
        self.assertEqual(error.job_id, self.client.lookup(error.request_id)["id"])
        self.assertEqual(self.client.wait(error.ticket, prefetch=()).job_id, error.job_id)
        self.assertEqual(sum(map(_submits_job, self.client.calls)), 1)

    def test_receipt_failure_on_submit_exposes_the_original_ticket(self):
        ticket = self.client.prepare(self.body)
        with patch("orbit_evals.checkpoint.os.fsync", side_effect=OSError("disk full")):
            with self.assertRaisesRegex(EvaluationError, "accepted") as raised:
                self.client.submit(ticket)
        self.assertEqual(raised.exception.ticket, ticket)
        self.assertEqual(raised.exception.job_id, "job-1")
        self.assertEqual(raised.exception.request_id, ticket.read()["request_id"])

    def test_checkpoint_recovers_implicit_selection_after_receipt_write_failure(self):
        self.fixture()
        checkpoint = self.root / "checkpoint"
        with patch("orbit_evals.checkpoint.os.fsync", side_effect=[None, None, OSError("disk full")]):
            with self.assertRaisesRegex(EvaluationError, "accepted") as raised:
                self.client.evaluate({**self.body, "tasks": []}, checkpoint=checkpoint, prefetch=())
        ticket = raised.exception.ticket
        self.assertTrue(ticket.read()["checkpoint"]["sent"])
        self.assertNotIn("job_id", ticket.read()["checkpoint"])
        with patch("orbit_evals.checkpoint.os.fsync", side_effect=OSError("disk full")):
            with self.assertRaisesRegex(EvaluationError, "accepted") as retry:
                self.client.resume(checkpoint)
        self.assertEqual(retry.exception.ticket, ticket)
        self.assertEqual(self.client.resume(checkpoint).job_id, raised.exception.job_id)
        self.assertEqual(ticket.read()["checkpoint"]["tasks"], ["one"])
        self.assertEqual(sum(map(_submits_job, self.client.calls)), 1)

    def test_acknowledged_tickets_only_reconnect_to_the_original_job(self):
        self.fixture()
        checkpoint = self.root / 'checkpoint'
        self.client.evaluate(self.body, checkpoint=checkpoint, prefetch=())
        for ticket in (Ticket(checkpoint / 'ticket.json'), self.ready(),
                       self.client.submit(self.client.prepare({**self.body, 'tasks': []}))):
            data = ticket.read()
            identity = data['request_id']
            self.assertEqual((data.get('checkpoint') or data['acknowledgement'])['job_id'], 'job-1')
            reader = FakeCLI(self.root / 'reader')
            for replaced in (False, True):
                if replaced:
                    reader.jobs[identity] = {**self.client.jobs[identity], 'id': 'job-2'}
                for operation in (reader.submit, reader.wait, reader.cancel):
                    with self.subTest(operation=operation.__name__, replaced=replaced):
                        with self.assertRaises(EvaluationConflict if replaced else EvaluationError):
                            operation(ticket)
                self.assertFalse(reader._pending)
            reader.close()
            self.assertFalse(any(_submits_job(c) or c[:2] in (('bench','wait'), ('bench','cancel'))
                                 for c in reader.calls))
            self.assertEqual(ticket.read(), data)

    def test_reconnected_ticket_is_tracked_without_creation(self):
        ticket = self.ready()
        reader = FakeCLI(self.root / 'reader')
        reader.jobs, reader.detail = self.client.jobs, self.client.detail
        self.assertEqual(reader.submit(ticket), ticket)
        self.assertFalse(any(_submits_job(c) for c in reader.calls))
        reader.close()
        self.assertEqual([c[2] for c in reader.calls if c[:2] == ('bench', 'cancel')], ['job-1'])

    def test_rejected_submission_never_recovers_old_result(self):
        previous = self.ready()
        ticket = self.client.prepare(self.body, request_id=previous.read()['request_id'])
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
            if args[:2]==('evidence','query') and not failed:
                failed.append(args); raise EvaluationError('read timed out',retryable=True)
            return call(*args,**kwargs)
        self.client.calls=[]
        with patch.object(self.client,'_call',side_effect=transport), patch('orbit_evals.client.time.sleep'):
            result=self.client.wait(ticket)
        self.assertEqual(len(failed), 1)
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
            if _submits_job(args):
                submissions.append(args);raise EvaluationError('write timeout',retryable=True)
            return call(*args,**kwargs)
        with patch.object(self.client,'_call',side_effect=transport):
            with self.assertRaisesRegex(EvaluationError,'uncertain'):self.client.submit(ticket)
        self.assertEqual(len(submissions),1)

    def test_checkpoint_reuses_original_revision_intent_and_options(self):
        self.fixture()
        first = self.client.report
        entry = first['methods'][0]['entries'][0]
        entry.update(attempt=1, scoring=1, cleanup='done',
                     verdict={'execution':'succeeded', 'score':0, 'maxScore':1})
        checkpoint = self.root / 'measurement'
        intent = {'generation': 'private-id'}
        options = dict(checkpoint=checkpoint, context={'lineage':'parent'}, intent=intent, prefetch=())
        initial = self.client.evaluate(self.body, **options)
        self.assertNotIn('artifacts', initial)
        self.assertNotIn('private-id', (checkpoint / 'ticket.json').read_text())
        second = copy.deepcopy(first)
        second['revision'] = 2
        second['methods'][0]['entries'][0]['verdict']['score'] = 1
        self.client.reports = [first, second]
        repeated = self.client.evaluate(self.body, **options)
        reader = FakeCLI(self.root / 'reader')
        reader.jobs, reader.reports = self.client.jobs, self.client.reports
        replay = asyncio.run(reader.resume_async(checkpoint, intent=intent))
        for result in (repeated, replay):
            self.assertEqual(result['report'], first)
            self.assertEqual(result['context'], initial['context'])
            self.assertEqual(result['trials'][0]['outcome']['score'], 0)
            self.assertEqual(result['validity'], {'valid':True, 'reason':None})
        calls = self.client.calls + reader.calls
        self.assertEqual(sum(_submits_job(c) for c in calls), 1)
        self.assertFalse(any(c[0] in ('evidence', 'artifacts') for c in calls))
        with self.assertRaises(EvaluationConflict):
            reader.resume(checkpoint, intent={'generation':'another'})
        with self.assertRaises(ValueError):
            reader.evaluate(self.body, request_id="", **options)
        with self.assertRaises(EvaluationConflict):
            reader.evaluate({**self.body, 'seeds':2}, **options)
        first['methods'][0]['entries'][0]['verdict']['score'] = 1
        with self.assertRaisesRegex(EvaluationConflict, 'changed'):
            reader.resume(checkpoint)
        reader.reports = [second]
        with self.assertRaisesRegex(EvaluationError, 'no report revision 1'):
            reader.resume(checkpoint)

    def test_checkpoint_wait_failure_detaches_and_reconnects(self):
        self.fixture()
        checkpoint = self.root / 'lost'
        original = self.client._call
        def disconnect(*args, **kwargs):
            if args[:2] == ('bench', 'wait'):
                with self.assertRaisesRegex(EvaluationConflict, 'already in use'):
                    FakeCLI(self.root / 'other').resume(checkpoint)
                raise EvaluationError('lost connection')
            return original(*args, **kwargs)
        with self.assertRaisesRegex(EvaluationError, 'lost connection'), self.client, \
                patch.object(self.client, '_call', side_effect=disconnect):
            self.client.evaluate(self.body, checkpoint=checkpoint)
        self.assertFalse(any(c[:2] == ('bench','cancel') for c in self.client.calls))
        reader = FakeCLI(self.root / 'reader')
        reader.jobs, reader.detail, reader.report = self.client.jobs, self.client.detail, self.client.report
        self.assertEqual(reader.resume(checkpoint)['report'], self.client.report)
        self.assertFalse(any(_submits_job(c) for c in reader.calls))

    def test_uncertain_checkpoint_never_blindly_resubmits(self):
        checkpoint = self.root / 'uncertain'
        original = self.client._call
        def timeout(*args, **kwargs):
            if _submits_job(args):
                raise EvaluationError('write timed out')
            return original(*args, **kwargs)
        with patch.object(self.client, '_call', side_effect=timeout):
            with self.assertRaisesRegex(EvaluationError, 'uncertain'):
                self.client.evaluate(self.body, checkpoint=checkpoint)
        with self.assertRaisesRegex(EvaluationError, 'uncertain'):
            self.client.resume(checkpoint)
        self.assertFalse(any(_submits_job(c) for c in self.client.calls))

    def test_checkpoint_prevents_redelivery_of_expanded_aggregate(self):
        ticket = self.ready()
        self.expand_job()
        with self.assertRaisesRegex(EvaluationConflict, 'sample coverage'):
            self.client.wait(ticket, on_invalid='return')
        self.assertFalse(any(c[0] == 'evidence' for c in self.client.calls))

    def expand_job(self):
        job = next(iter(self.client.jobs.values()))
        job['spec']['tasks'].append('two')
        job.update(submittedTaskSet='a' * 12, taskSet='b' * 12)
        trials = self.client.detail['trials']
        trials.append({**trials[0], 'task':'two', 'id':'job-1.00002'})
        entries = self.client.report['methods'][0]['entries']
        entries.append({**entries[0], 'task':'two', 'trial':'job-1.00002'})

    def test_ticket_retains_implicit_tasks_across_retries_and_reconnection(self):
        self.fixture()
        ticket = self.client.prepare({**self.body, 'tasks': []})
        original = ticket.read()
        self.client.uncertain = True
        self.client.submit(ticket)
        self.assertEqual(ticket.read()['body'], original['body'])
        self.assertEqual(ticket.read()['payload_digest'], original['payload_digest'])
        reader = FakeCLI(self.root / 'reader')
        reader.jobs, reader.detail, reader.report = self.client.jobs, self.client.detail, self.client.report
        reopened = Ticket(ticket.path)
        self.assertTrue(reader.wait(reopened, prefetch=())['validity']['valid'])
        self.expand_job()
        reader.submit(reopened)
        with self.assertRaisesRegex(EvaluationConflict, 'sample coverage'):
            reader.wait(reopened, on_invalid='return')
        self.assertFalse(any(c[0] == 'evidence' for c in reader.calls))

    def test_implicit_ticket_without_first_acknowledgement_cannot_adopt_current_scope(self):
        self.fixture()
        ticket = self.client.prepare({**self.body, 'tasks': []})
        legacy = ticket.read()
        self.client.submit(ticket)
        ticket.path.write_text(json.dumps(legacy))
        with self.assertRaisesRegex(EvaluationConflict, 'original evaluation scope'):
            self.client.wait(ticket)

    def test_recreated_ticket_and_lost_ack_cannot_pin_an_already_expanded_job(self):
        self.fixture()
        body = {**self.body, 'tasks': []}
        original = self.client.submit(self.client.prepare(body))
        identity = original.read()['request_id']
        self.expand_job()
        reader = FakeCLI(self.root / 'reader')
        reader.jobs = self.client.jobs
        for lost in (False, True):
            reader.uncertain = lost
            fresh = reader.prepare(body, request_id=identity)
            with self.assertRaisesRegex(EvaluationConflict, 'task set expanded'):
                reader.submit(fresh)
            self.assertNotIn('acknowledgement', fresh.read())
            self.assertFalse(reader._pending)
        reader.close()
        self.assertFalse(any(c[:2] == ('bench','cancel') for c in reader.calls))

    def test_checkpoint_lost_before_ack_cannot_freeze_expanded_job_on_resume(self):
        self.fixture()
        checkpoint = self.root / 'lost'
        self.client.evaluate({**self.body, 'tasks': []}, checkpoint=checkpoint, prefetch=())
        first = copy.deepcopy(self.client.report)
        self.expand_job()
        self.client.report['revision'] = 2
        self.client.reports = [first, self.client.report]
        self.assertEqual(self.client.resume(checkpoint)['report'], first)
        ticket = Ticket(checkpoint / 'ticket.json')
        data = ticket.read()
        for key in ('tasks', 'job_id', 'revision', 'report_digest', 'validity'):
            del data['checkpoint'][key]
        ticket._save(data)
        with self.assertRaisesRegex(EvaluationConflict, 'task set expanded'):
            self.client.resume(checkpoint)
        self.assertNotIn('tasks', ticket.read()['checkpoint'])

    def test_implicit_tasks_on_direct_and_checkpoint_evaluations(self):
        self.fixture()
        body = {**self.body, 'tasks': []}
        self.assertTrue(self.client.evaluate(body, prefetch=())['validity']['valid'])
        checkpoint = self.root / 'receipt'
        self.client.jobs.clear()
        self.client.evaluate(body, checkpoint=checkpoint, prefetch=())
        self.assertTrue(self.client.resume(checkpoint)['validity']['valid'])

    def test_sample_plan_uses_explicit_sample_ids(self):
        self.fixture()
        del self.body['seeds']
        self.body['samplePlan'] = {'items':[{'taskId':'one','sampleId':'episode-A'}]}
        for row in (self.client.detail['trials'][0], self.client.report['methods'][0]['entries'][0]):
            del row['seed']
            row['sampleRef'] = 'episode-A'
        self.assertTrue(self.client.evaluate(self.body, prefetch=())['validity']['valid'])

    def test_cli_nonzero_execution_can_still_have_a_valid_zero(self):
        self.fixture()
        self.client.wait_status = 1
        self.client.detail['trials'][0]['outcome']['execution'] = 'failed'
        entry = self.client.report['methods'][0]['entries'][0]
        entry['verdict'] = {'execution':'failed', 'score':0, 'maxScore':1}
        result = self.client.evaluate(self.body, prefetch=())
        self.assertTrue(result['validity']['valid'])
        self.assertEqual(result['report']['methods'][0]['official']['value'], 0)
        self.client.wait_status = 2
        with self.assertRaises(EvaluationError):
            self.client.evaluate(self.body, on_invalid='return')

    def test_on_invalid_returns_diagnostics_but_never_skips_cleanup(self):
        self.fixture()
        self.client.wait_status = 1
        outcome = self.client.detail['trials'][0]['outcome']
        outcome.update(evaluation='invalid', score=None, failure='grader_error')
        method = self.client.report['methods'][0]
        method.update(invalid=1, official={'value':None, 'partial':True})
        method['entries'][0].update(evaluation='invalid', value=None, failure='grader_error')
        checkpoint = self.root / 'diagnostics'
        result = self.client.evaluate(self.body, checkpoint=checkpoint, on_invalid='return')
        self.assertEqual(result['validity'], {'valid':False, 'reason':'invalid_trials'})
        self.assertEqual(result['report'], self.client.report)
        self.assertEqual(self.client.resume(checkpoint)['validity'], result['validity'])
        outcome['cleanup'] = 'failed'
        with self.assertRaisesRegex(EvaluationError, 'cleanup'):
            self.client.evaluate(self.body, on_invalid='return')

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
        events = []
        self.client.on_timing = events.append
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
        self.assertEqual([e["phase"] for e in events], [
            "plan", "wait", "publication_wait", "wait", "report", "evidence",
        ])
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

    def test_artifacts_come_from_one_report_query_and_results_stay_dicts(self):
        result=self.client.wait(self.ready())
        self.assertIsInstance(result,dict); self.assertIsInstance(result,EvaluationResult)
        self.assertEqual([(a['run_id'],a['phase']) for a in result['artifacts']], [('run-s','solve'),('run-v','verify')])
        self.assertFalse(any(c[0]=='artifacts' for c in self.client.calls))
        self.assertEqual(sum(c[:2]==('evidence','query') for c in self.client.calls),1)
        self.assertEqual(json.loads(json.dumps(result))['report'],self.client.report)

    def test_feedback_preserves_primary_and_minimized_official_metric_on_historical_revision(self):
        self.ready()
        first = self.client.report
        first['official']['metric'] = 'loss'
        metrics = [{'name':'score', 'primary':True}, {'name':'loss', 'higherIsBetter':False}]
        self.assertEqual(evaluation_metric({'metrics':metrics, 'official':first['official']}),
                         {'name':'loss', 'direction':'minimize'})
        self.assertEqual(evaluation_metric({'metrics':metrics}), {'name':'score', 'direction':'maximize'})
        entry = first['methods'][0]['entries'][0]
        entry.update(value=25, attempt=2, scoring=1, verdict={'execution':'succeeded',
                     'score':1, 'maxScore':4, 'metrics':{'loss':2.125}})
        second = copy.deepcopy(first)
        second['revision'] = 2
        second['methods'][0]['entries'][0]['verdict']['metrics']['loss'] = 0
        self.client.reports = [first, second]
        old = self.client.result('job-1', report_revision=1, prefetch=())
        self.assertNotIn('artifacts', old)
        self.assertEqual(evaluation_samples(old)[0]['artifacts'], [])
        with patch.object(self.client, 'query_evidence', wraps=self.client.query_evidence) as query:
            row, = feedback_samples(old)
            body = query.call_args.args[0]
            self.assertEqual((body['reportRevision'], body['methods'], body['include'], body['content']),
                             (1, ['candidate'], [], False))
        self.assertEqual((row['metric'], row['value'], row['primaryValue'], row['attempt']),
                         ('loss', 2.125, 25, 2))
        self.assertEqual((row['artifacts'], row['evidence']), ([], {}))
        self.assertFalse(any(c[0] == 'artifacts' for c in self.client.calls))

    def test_feedback_uses_score_percentage_and_keeps_unavailable_values_missing(self):
        self.ready()
        self.client.report['metric'] = 'loss'
        self.client.report['official']['metric'] = 'score'
        entry = self.client.report['methods'][0]['entries'][0]
        entry.update(value=0.125, verdict={'execution':'succeeded', 'score':1, 'maxScore':4})
        for evaluation, maximum, expected in [('valid',4,25), ('valid',None,None), ('invalid',4,None)]:
            with self.subTest(evaluation=evaluation, maximum=maximum):
                entry['evaluation'] = evaluation
                entry['verdict']['maxScore'] = maximum
                result = self.client.result('job-1', prefetch=())
                row, = feedback_samples(result)
                self.assertEqual((row['metric'], row['value'], row['primaryValue']), ('score', expected, 0.125))
                self.assertEqual(row['outcome']['evaluation'], evaluation)

    def test_feedback_rejects_nonfinite_and_boolean_metric_values(self):
        self.ready()
        self.client.report['official']['metric'] = 'loss'
        entry = self.client.report['methods'][0]['entries'][0]
        for value in (float('nan'), float('inf'), float('-inf'), True):
            with self.subTest(value=value):
                entry['verdict'] = {'execution':'succeeded', 'metrics':{'loss':value}}
                result = self.client.result('job-1', prefetch=())
                with self.assertRaises(EvaluationError):
                    list(feedback_samples(result))

    def test_feedback_stream_checks_every_sample_and_method(self):
        result = self.client.wait(self.ready(), prefetch=())
        sample, = result.scores
        for rows in ([], [sample, sample], [dict(sample, method='other')], [dict(sample, task='other')],
                     [dict(sample, trial='extra')], [dict(sample, scoring=3)], [dict(sample, value=100)]):
            with self.subTest(rows=rows), patch.object(result, 'samples', return_value=iter(rows)):
                with self.assertRaises(EvaluationError):
                    list(feedback_samples(result))
        entries = result['report']['methods'][0]['entries']
        entries.append(copy.deepcopy(entries[0]))
        with self.assertRaisesRegex(EvaluationError, 'duplicate trial'):
            list(feedback_samples(result))

    def test_feedback_requires_one_selected_method_and_confirmed_cleanup(self):
        self.ready()
        methods = self.client.report['methods']
        other = copy.deepcopy(methods[0])
        other.update(method='baseline')
        other['entries'][0]['trial'] = 'job-1.00002'
        methods.append(other)
        result = self.client.result('job-1', prefetch=())
        for choice in (None, 'unknown'):
            with self.assertRaisesRegex(EvaluationError, 'select one method'):
                list(feedback_samples(result, method=choice))
        row, = feedback_samples(result, method='baseline')
        self.assertEqual((row['method'], row['trial']), ('baseline', 'job-1.00002'))
        result['cleanup']['complete'] = False
        with self.assertRaisesRegex(EvaluationError, 'cleanup'):
            list(feedback_samples(result, method='baseline'))

    def test_feedback_exposes_unpinned_history_and_only_requested_evidence(self):
        self.client.trajectory_pinned = False
        result = self.client.wait(self.ready(), prefetch=())
        include = ('agent_trajectory', 'verification')
        row, = feedback_samples(result, include=iter(include))
        self.assertEqual(set(row['evidence']), set(include))
        self.assertFalse(row['evidence']['agent_trajectory']['pinned'])
        self.assertIn('content', row['evidence']['agent_trajectory'])
        self.assertEqual(row['verification'], {'by':'orbit','environment':'separate'})
        self.assertEqual(row['artifacts'], [])
        sample, = result.samples(include=iter(['verification']))
        self.assertEqual(list(sample['evidence']), ['verification'])
        result.export(self.root/'scores', include=iter(['scores']))
        self.assertIn('--include', self.client.calls[-1])

    def test_explicit_empty_selections_never_read_or_export_every_sample(self):
        result = self.client.wait(self.ready(), prefetch=())
        self.client.calls.clear()
        for field in ('methods', 'tasks', 'trials', 'samples'):
            with self.subTest(field=field):
                selection = {field:[]}
                self.assertEqual(result.evidence(**selection), [])
                self.assertEqual(list(result.trajectories(**selection)), [])
                with self.assertRaisesRegex(ValueError, 'empty selection'):
                    result.export(self.root/'all', **selection)
        self.assertFalse(self.client.calls)

    def test_an_older_daemon_still_lists_artifacts_per_run(self):
        self.client.evidence_unsupported=True
        result=self.client.wait(self.ready())
        self.assertEqual([(a['run_id'],a['phase']) for a in result['artifacts']], [('run-s','solve'),('run-v','verify')])
        self.assertIn(('artifacts','run-s','--json'),self.client.calls)

    def test_result_views_read_one_revision_page_by_page(self):
        result=self.client.wait(self.ready())
        entry=self.client.report['methods'][0]['entries'][0]
        self.client.report['methods'][0]['entries']=[dict(entry,trial=f'job-1.0000{i}',task=t) for i,t in enumerate(['one','two','three'],1)]
        sent=[]; query=self.client.query_evidence
        with patch.object(self.client,'query_evidence',side_effect=lambda body: sent.append(body) or query(body)):
            self.assertEqual([s['task'] for s in result.samples(page_size=1)],['one','two','three'])
            self.assertEqual([b.get('cursor') for b in sent],[None,'1','2'])
            self.assertTrue(all(b['reportRevision']==1 and b['job']=='job-1' for b in sent))
            self.assertEqual(len(result.scores), 3)
            self.assertEqual(sent[-1]['limit'], 1000)
            rows=list(result.trajectories(outcome='fail',tasks=['two']))
            self.assertNotIn('limit', sent[-1])
            self.assertEqual([r['trajectory'] for r in rows],[{'steps':[{'step_id':1}]}])
            self.assertEqual((sent[-1]['outcome'],sent[-1]['content'],sent[-1]['include']),('fail',True,['agent_trajectory']))
            self.client.trajectory_status='missing'
            self.assertIsNone(next(result.trajectories())['trajectory'])
            with self.assertRaisesRegex(EvaluationError,'missing'): next(result.trajectories(strict=True))
        with self.assertRaises(ValueError): list(result.samples(include=['nonsense']))
        with self.assertRaises(ValueError): list(result.samples(tasks='one'))
        with patch.object(self.client,'query_evidence',return_value={'job':'job-1','reportRevision':2,'samples':[]}):
            with self.assertRaisesRegex(EvaluationError,'another report'): list(result.samples())

    def test_result_rejects_incomplete_or_repeated_evidence_before_yielding_that_page(self):
        result = self.client.wait(self.ready(), prefetch=())
        first = {"job": result.job_id, "reportRevision": result.report_revision,
                 "counts": {"planned": 5, "matched": 3, "excluded": {"task": 2}},
                 "samples": [{"position": 0}], "nextCursor": "next"}
        last = dict(first, samples=[{"position": 2}, {"position": 4}], nextCursor=None)
        for bad in (first, dict(last, samples=[{"position": 2}]),
                    dict(last, samples=[{"position": 2}, {"position": 2}]),
                    dict(last, samples=[{"position": 0}, {"position": 4}]),
                    dict(last, samples=[{"position": 2}, {"position": 5}]),
                    dict(last, samples=[], nextCursor="another"),
                    dict(last, samples=[{"position": 2}], nextCursor="next"),
                    dict(last, samples=[{"position": 2}], nextCursor=""),
                    dict(last, samples=[{"position": True}, {"position": 4}]),
                    dict(last, counts=None), dict(last, samples=None),
                    {k: v for k, v in last.items() if k != "nextCursor"},
                    dict(last, counts={"planned": 7, "matched": 3}),
                    dict(last, counts={"planned": 5, "matched": 2}),
                    dict(last, nextCursor="extra")):
            with self.subTest(page=bad), patch.object(
                    self.client, "query_evidence", side_effect=[first, bad]) as read:
                rows = result.samples()
                self.assertEqual(next(rows)["position"], 0)
                with self.assertRaisesRegex(EvaluationError, "evidence") as caught:
                    next(rows)
                self.assertEqual(caught.exception.job_id, result.job_id)
                self.assertEqual(read.call_count, 2)
        with patch.object(self.client, "query_evidence", side_effect=[first, last]):
            self.assertEqual([r["position"] for r in result.samples()], [0, 2, 4])
        empty = dict(first, counts={"planned": 5, "matched": 0}, samples=[], nextCursor=None)
        with patch.object(self.client, "query_evidence", return_value=empty):
            self.assertEqual(result.scores, [])

    def test_historical_results_read_the_requested_revision(self):
        self.ready()
        first=copy.deepcopy(self.client.report); second=dict(copy.deepcopy(first),revision=2)
        self.client.reports=[first,second]
        self.assertEqual(self.client.result('job-1').report_revision,2)
        old=self.client.result('job-1',report_revision=1)
        self.assertEqual((old.job_id,old.report_revision),('job-1',1))
        self.assertEqual(len(old['artifacts']),2)
        self.assertTrue(old['cleanup']['complete'])
        with self.assertRaisesRegex(EvaluationError,'no report revision 3'): self.client.result('job-1',report_revision=3)

    def test_a_historical_result_never_mixes_in_the_current_trial(self):
        self.ready()
        first=copy.deepcopy(self.client.report)
        first['methods'][0]['entries'][0].update(value=100,attempt=1,scoring=1,cleanup='done',
            verdict={'execution':'succeeded','score':1,'maxScore':1})
        second=copy.deepcopy(first); second['revision']=2
        second['methods'][0]['entries'][0].update(value=0,scoring=2,
            verdict={'execution':'succeeded','score':0,'maxScore':1})
        self.client.reports=[first,second]
        # The current trial was judged again to 0; revision 1 said 1.
        old=self.client.result('job-1',report_revision=1)
        self.assertIn(('bench','show','job-1','--job-only','--json'),self.client.calls)
        self.assertEqual([s['verdict']['score'] for s in old.scores],[1])
        self.assertEqual([t['outcome']['score'] for t in old['trials']],[1])
        self.assertEqual(old['trials'][0]['verification'],{'by':'orbit','environment':'separate'})
        row,=evaluation_samples(old)
        self.assertEqual((row['value'],row['outcome']['score'],row['reportRevision'],row['attempt'],row['scoring']),
                         (100,1,1,1,1))
        self.assertNotIn('summary',old)
        current=self.client.result('job-1')
        self.assertEqual(current.report_revision,2)
        self.assertEqual(evaluation_samples(current)[0]['outcome']['score'],0)
        reads=[c for c in self.client.calls if c[:2]==('bench','report')]
        self.assertTrue(all('--latest' in c or '--revision' in c for c in reads))

    def test_export_keeps_the_revision_and_selection(self):
        result=self.client.wait(self.ready())
        receipt=result.export(self.root/'out',outcome='pass',tasks=['one'],methods=['candidate'])
        self.assertEqual(receipt['runs'],1)
        call=next(c for c in self.client.calls if c[:2]==('trajectory','export'))
        self.assertEqual(call[call.index('--report')+1],'1')
        self.assertEqual(call[call.index('--outcome')+1],'pass')
        self.assertEqual(call[call.index('--method')+1],'candidate')
        self.assertIn('--tasks-file',call)
        self.assertEqual([call[i+1] for i,a in enumerate(call) if a=='--include'],['agent_trajectory'])
        result.export(self.root/'scores',include=['scores','verification'])
        call=[c for c in self.client.calls if c[:2]==('trajectory','export')][-1]
        self.assertEqual([call[i+1] for i,a in enumerate(call) if a=='--include'],['scores','verification'])
        with self.assertRaises(ValueError): result.export(self.root/'other',trials=['job-1.00001'])
        with self.assertRaises(ValueError): result.export(self.root/'other',include=['nonsense'])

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
        client._pending['other'] = {'job_id': 'job-2', 'digest': 'unrelated'}
        client.detail, client.report = self.client.detail, self.client.report
        async def run():
            # Saturate the default executor with the blocked submission.
            asyncio.get_running_loop().set_default_executor(ThreadPoolExecutor(max_workers=1))
            task = asyncio.create_task(client.evaluate_async(self.body))
            async with asyncio.timeout(3):
                while not started.is_set():
                    await asyncio.sleep(0.01)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await asyncio.wait_for(task, 5)
        try:
            asyncio.run(run())
        finally:
            released.set()
        self.assertEqual(list(client._pending), ['other'])
        self.assertFalse(client._closing)
        self.assertEqual([call[2] for call in client.calls if call[:2] == ('bench', 'cancel')], ['job-1'])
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

    def test_executable_bits_match_typescript_and_survive_snapshot(self):
        entry = self.source/'main.py'
        initial = source_digest(self.source)
        digests = set()
        for mode in (0o755, 0o744, 0o644):
            entry.chmod(mode)
            result = self.ts_digest()
            self.assertEqual(result.returncode, 0, result.stderr)
            destination, digest = snapshot(self.source, self.root/str(mode))
            self.assertEqual(result.stdout.strip(), digest)
            self.assertEqual((destination/'main.py').stat().st_mode & 0o111, mode & 0o111)
            digests.add(digest)
        self.assertEqual(len(digests), 3)
        self.assertEqual(source_digest(self.source), initial)

    def test_digest_without_executable_bits_requires_review(self):
        checksum = hashlib.sha256((self.source/'main.py').read_bytes()).hexdigest()
        legacy = "sha256:" + hashlib.sha256(encode([["main.py", checksum]])).hexdigest()
        with self.assertRaisesRegex(ValueError, "legacy candidate digest"):
            protocol._capture(self.source, expected_digest=legacy)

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
