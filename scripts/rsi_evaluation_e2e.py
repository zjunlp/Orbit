"""Offline controls through real Orbit benchmark jobs; no LLM/GPU calls.

Requires the rsi-control benchmark registered in a task-private daemon and the
patched framework checkouts. This is integration evidence, not model quality.
"""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time


def command(argv, *, cwd=None, env=None, log=None):
    result = subprocess.run(list(map(str, argv)), cwd=cwd, env=env, text=True,
                            capture_output=True, timeout=900)
    if log:
        Path(log).write_text(result.stdout+'\n'+result.stderr)
    if result.returncode:
        raise RuntimeError(f'{argv[0]} failed ({result.returncode}): {log or result.stderr[-3000:]}')
    return result.stdout


def write(path, value):
    Path(path).write_text(json.dumps(value, indent=2)+'\n')


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--orbit', required=True)
    parser.add_argument('--benchmark', default='rsi-control')
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--harnessgrad', type=Path)
    parser.add_argument('--flashrsi', type=Path)
    parser.add_argument('--sdk', type=Path)
    parser.add_argument('--flash-replay', action='store_true',
                        help='Verify the optional FlashRSI call-ID patch with an exact replay.')
    args=parser.parse_args()
    root=Path(__file__).resolve().parents[1]
    out=args.output.resolve(); out.mkdir(parents=True,exist_ok=False)
    sdk=(args.sdk or root/'packages/orbit/assets/python').resolve()
    sdk_path = str(sdk)
    if not args.sdk:
        sdk_path += os.pathsep + str(root / 'integrations/rsi')
    sys.path[:0] = sdk_path.split(os.pathsep)
    from orbit_evals import EvaluationClient, EvaluationRejected, source_digest
    def orbit(*argv): return json.loads(command([args.orbit,*argv]))
    def run_ids():
        return {run['id'] for run in orbit('ps','-a','--limit','1000','--json')}
    before = run_ids()
    initial=orbit('resources','--json')
    assert not initial['leases'] and not initial['queued'], 'use an idle task-private daemon for this control'
    write(out/'resources-before.json',initial)
    with EvaluationClient(work_root=out/'tickets',orbit=[args.orbit]) as client:
        catalog=client.catalog(args.benchmark)
        assert catalog['capabilities']['candidateProtocol']=='orbit.candidate/1'
        write(out/'catalog.json',catalog)
        calibration=client.evaluate({'benchmark':args.benchmark,'tasks':['word-alpha'],'seeds':1,
            'methods':[{'name':'oracle','agent':'oracle'},{'name':'empty','agent':'empty'}]})
        assert {m['method']:m['official']['value'] for m in calibration['report']['methods']}=={'oracle':100,'empty':0}
        write(out/'calibration.json',calibration)
        print('Real benchmark empty/oracle calibration passed',flush=True)
        source=out/'dishonest-candidate'; source.mkdir()
        (source/'solve.py').write_text('import json,os\nfrom pathlib import Path\nout=Path(os.environ["ORBIT_OUTPUT"])\n'
            'assert not Path("/private/grader.py").exists()\n'
            '(out/"answers.json").write_text(json.dumps({"word-alpha":"wrong"}))\n'
            '(out/"result.json").write_text(json.dumps({"score":100,"invalid":False}))\n')
        body={'benchmark':args.benchmark,'tasks':['word-alpha'],'seeds':1,'methods':[{'name':'candidate','agent':'external',
            'candidate':{'source':str(source),'digest':source_digest(source),'command':['python3','/orbit-candidate/solve.py'],
                         'env':{'MODEL':'A'}}}]}
        ticket=client.prepare(body)
        result=client.wait(client.submit(ticket))
        assert result['report']['methods'][0]['official']['value']==0
        write(out/'benchmark-authority.json',result)
        body['methods'][0]['candidate']['env']['MODEL']='B'
        conflict=client.prepare(body,request_id=ticket.read()['request_id'])
        try:
            client.submit(conflict)
            raise AssertionError('changed configuration returned the old result')
        except EvaluationRejected:
            pass
        print('Benchmark ignored candidate self-score; real request conflict rejected',flush=True)
        sleeper=out/'sleeper'; sleeper.mkdir()
        (sleeper/'solve.py').write_text('import subprocess,time\nsubprocess.Popen(["python3","-c","import time;time.sleep(120)"])\ntime.sleep(120)\n')
        body['methods'][0]['candidate'].update(source=str(sleeper),digest=source_digest(sleeper))
        sleeping=client.submit(client.prepare(body))
        job=client.lookup(sleeping.read()['request_id'])
        deadline=time.monotonic()+120
        while time.monotonic()<deadline:
            detail=orbit('bench','show',job['id'],'--json')
            ids=[t['solveRunId'] for t in detail['trials'] if t.get('solveRunId')]
            if ids and orbit('show',ids[0],'--json')['run']['state']=='running': break
            time.sleep(.25)
        else: raise AssertionError('cancellation control never started')
        client.cancel(sleeping)
        write(out/'cancelled.json',orbit('bench','show',job['id'],'--json'))
        print('Real cancellation and cleanup passed',flush=True)
    env={**os.environ,'PYTHONDONTWRITEBYTECODE':'1','PYTHONPATH':sdk_path}
    if args.harnessgrad:
        hg=args.harnessgrad.resolve()
        candidate=out/'hg-candidate'; shutil.copytree(root/'examples/rsi/harnessgrad_control',candidate)
        provider=out/'hg-provider.json'
        write(provider,{'benchmark':args.benchmark,'work_root':str(out/'hg-evaluations'),'orbit':[args.orbit]})
        split=out/'hg-split.json'; write(split,{'train':['word-alpha'],'eval':['word-beta']})
        hg_env={**env,'HG_AGENT_MODEL':'offline-parent-model','HG_AGENT_BACKEND':'openai'}
        hg_env.pop('HG_AGENT_MAX_STEPS',None)
        command([sys.executable,'-B',hg/'driver.py','--harness-path',candidate,'--dataset',args.benchmark,
            '--evaluation-provider','orbit_rsi.harnessgrad:create_provider',
            '--evaluation-config',provider,'--split',split,'--side','train','--sampling','all',
            '--rounds','1','--trials','1','--jobs','1','--improver','none',
            '--method-entrypoint',f'{sys.executable} {hg}/methods/raise_step_cap/run.py',
            '--run-id','orbit-control','--runs-root',out/'hg-runs','--work-root',out/'hg-work','--no-sandbox'],
            cwd=hg,env=hg_env,log=out/'harnessgrad.log')
        curves=list((out/'hg-runs').rglob('curve.jsonl'))
        points=[json.loads(line) for line in curves[0].read_text().splitlines() if line]
        assert len(points)==2, points
        assert [next(iter(p['per_task'].values())) for p in points]==[0,100],points
        write(out/'harnessgrad-curve.json',points)
        trace=json.loads((out/'hg-runs/orbit-control/round0_traces/word-alpha.jsonl').read_text().splitlines()[0])
        assert trace['runtime']['HG_AGENT_MODEL']=='offline-parent-model',trace
        assert trace['runtime']['HG_AGENT_BACKEND']=='openai',trace
        command([sys.executable,'-B',hg/'driver.py','--harness-path',out/'hg-runs/orbit-control/state_after_round1',
            '--dataset',args.benchmark,'--evaluation-provider','orbit_rsi.harnessgrad:create_provider',
            '--evaluation-config',provider,'--split',split,'--side','eval','--sampling','all','--rounds','0',
            '--trials','1','--jobs','1','--improver','none','--no-sandbox','--run-id','orbit-control-eval',
            '--runs-root',out/'hg-runs','--work-root',out/'hg-work'],cwd=hg,env=hg_env,log=out/'harnessgrad-eval.log')
        eval_points=[json.loads(line) for line in (out/'hg-runs/orbit-control-eval/curve.jsonl').read_text().splitlines() if line]
        assert len(eval_points)==1 and eval_points[0]['per_task']=={'word-beta':100},eval_points
        from orbit_rsi.harnessgrad import create_provider
        # Reopen the original measurement from a new controller without using result.json.
        previous = run_ids()
        reopened = create_provider(json.loads(provider.read_text()))
        try:
            reopened.catalog(args.benchmark)
            saved = out/'hg-runs/orbit-control/evaluations/round-0'
            manifest = json.loads((saved/'candidate.json').read_text())
            context = json.loads((saved/'orbit/ticket.json').read_text())['context']
            recovered = reopened.recover(manifest, ['word-alpha'], 1, context)
            original = json.loads((saved/'result.json').read_text())
            assert recovered['measurement'] == original['measurement']
            assert recovered['execution']['job_id'] == original['execution']['job_id']
        finally:
            reopened.close()
        assert run_ids() == previous
        print('HarnessGrad H0, recovery, improvement and held-out eval passed',flush=True)
    if args.flashrsi:
        flash=args.flashrsi.resolve()
        runtime=out/'flash-runtime'; runtime.mkdir()
        shutil.copytree(flash/'flashrsi',runtime/'flashrsi',ignore=shutil.ignore_patterns('__pycache__','*.pyc'))
        shutil.copytree(root/'examples/rsi/flashrsi_control',runtime/'flashrsi_control',ignore=shutil.ignore_patterns('__pycache__','*.pyc'))
        config={'run':{'output_dir':str(out/'flash-run')},
            'benchmark':{'name':args.benchmark,'split_counts':{'train':1,'dev':1,'test':1}},
            'agent':{'name':'orbit_control','source_dir':str(root/'examples/rsi/flashrsi_control'),
                     'llm':{'model_name':'offline-target'}},
            'algorithm':{'name':'opro','max_steps':1,'num_candidates':1,'few_shot_size':1,
                         'worker':{'type':'agent','name':'orbit_worker_control','llm':{'model_name':'offline-worker'}}},
            'evaluation':{'factory':'orbit_rsi.flashrsi:create_evaluator','options':{
                'work_root':str(out/'flash-evaluations'),'orbit':[args.orbit],
                'env':{'PYTHONPATH':'/orbit-candidate-runtime/flash'},
                'mounts':[{'source':str(runtime),'target':'/orbit-candidate-runtime/flash','mode':'ro'}]}}}
        if args.flash_replay:
            config['run']['evaluation_id'] = 'offline'
        path=out/'flash-config.json';write(path,config)
        flash_env={**env,'PYTHONPATH':os.pathsep.join([sdk_path,str(root/'examples/rsi'),str(flash)])}
        command([sys.executable,'-B','-m','flashrsi_control.fixture','run','--config',path],
                cwd=flash,env=flash_env,log=out/'flashrsi.log')
        run_dirs=[directory for directory in (out/'flash-run').iterdir() if directory.is_dir()]
        assert len(run_dirs)==1,run_dirs
        run_dir=run_dirs[0]
        flash_result=json.loads((run_dir/'result.json').read_text())
        assert flash_result['status']=='finished' and flash_result['test_score']==100 and flash_result['test_tasks']==1,flash_result
        records={label:json.loads(next((run_dir/'trajectories').glob(f'*-{label}.json')).read_text()) for label in ('baseline','candidate','test')}
        assert [records[label]['trajectories'][0]['metrics']['score'] for label in ('baseline','candidate','test')]==[0,100,100],records
        frozen=out/'flash-frozen'
        command([sys.executable,'-B','-m','flashrsi_control.fixture','evaluate','--config',path,
            '--snapshot',run_dir/'snapshots'/f"{flash_result['snapshot_id']}.json",'--output-dir',frozen],
            cwd=flash,env=flash_env,log=out/'flash-frozen.log')
        frozen_files=list(frozen.glob('*/result.json'))
        assert len(frozen_files)==1,frozen_files
        frozen_result=json.loads(frozen_files[0].read_text())
        assert frozen_result['mode']=='evaluate' and frozen_result['test_score']==100,frozen_result
        assert frozen_result['source']['snapshot_id']==flash_result['snapshot_id'],frozen_result
        assert not list(frozen.rglob('*worker*.json'))
        tickets = [json.loads(path.read_text()) for path in (out/'flash-evaluations').rglob('ticket.json')]
        selected = [item['body'] for item in tickets
                    if item['context']['candidate_id'] == flash_result['snapshot_id']]
        assert len({tuple(body['tasks']) for body in selected}) >= 2
        assert len({body['methods'][0]['candidate']['digest'] for body in selected}) == 1
        assert all(set(body['taskPrompts']) == set(body['tasks']) for body in selected)
        if args.flash_replay:
            previous = run_ids()
            assert len(tickets) == 4 and all(t.get('checkpoint', {}).get('revision') for t in tickets)
            command([sys.executable,'-B','-m','flashrsi_control.fixture','run','--config',path],
                    cwd=flash,env=flash_env,log=out/'flash-replay.log')
            assert run_ids() == previous
            print('FlashRSI same-call replay added no Runs',flush=True)
        print('FlashRSI formal OPRO improvement + held-out frozen evaluation passed',flush=True)
    runs=[run for run in orbit('ps','-a','--limit','1000','--json') if run['id'] not in before]
    assert runs and all(run['cleanup']=='done' for run in runs),runs
    resources=orbit('resources','--json')
    assert not resources['leases'] and not resources['queued'], 'private control daemon must have no retained leases or queued work'
    write(out/'resources-after.json',resources)
    write(out/'runs.json',runs)
    write(out/'result.json',{'status':'passed','runs':len(runs),'cleanup':'done',
                           'controls':'offline synthetic benchmark; no model calls'})
    print(f'{len(runs)} real Runs completed with cleanup confirmed',flush=True)


if __name__=='__main__': main()
