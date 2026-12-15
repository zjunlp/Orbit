#!/usr/bin/env -S python3 -B
"""Synthetic, offline integration control. Not a research benchmark."""
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'sdk'))
from orbit_bench import main, valid, invalid

HERE = Path(__file__).resolve().parent
WORDS = ('alpha', 'beta', 'gamma')


def tasks(req):
    return {'tasks': [{'id': f'word-{word}', 'title': f'Offline word {word}',
                      'public': {'prompt': f'Answer with the word {word}.'},
                      'supported': True, 'reason': None, 'tags': {'suite': 'synthetic-control'}}
                     for word in WORDS],
            'metrics': [{'name': 'score', 'label': 'Exact answer', 'primary': True,
                         'higherIsBetter': True, 'range': [0, 100], 'unit': '%'}],
            'official': {'name': 'Synthetic exact answer', 'version': '1', 'metric': 'score',
                         'unit': 'task', 'errors': 'exclude'},
            'capabilities': {'identity': {'id': 'rsi-control', 'name': 'RSI integration control', 'version': '1'},
                             'methods': ['external', 'oracle', 'empty'],
                             'candidateProtocol': 'orbit.candidate/1', 'candidateInputKind': 'text',
                             'conditions': {'Scope': 'Explicit offline fixture; no model calls or research claims'},
                             'scoreKind': 'binary', 'rescore': 'evidence'}}


def mount(source, target):
    return {'source': str(source), 'target': target, 'mode': 'ro'}


def spec(req):
    return {'image': req['benchmark']['config']['image'], 'workdir': '/tmp', 'network': False,
            'resources': {'cpus': 1, 'memGB': 1, 'gpus': 0}, 'timeoutMin': 2,
            'mounts': [], 'env': {'PYTHONDONTWRITEBYTECODE': '1'}}


def solve(req):
    task = req['trial']['task']
    word = task.removeprefix('word-')
    if word not in WORDS:
        raise ValueError('unknown control task')
    method = req['trial']['method']
    run = spec(req)
    if method['agent'] in ('oracle', 'empty'):
        run['command'] = ['python', '-c',
            'import json,os;from pathlib import Path;Path(os.environ["ORBIT_OUTPUT"],"answers.json").write_text(json.dumps('+repr({task: word if method['agent']=='oracle' else ''})+'))']
    elif method.get('candidate'):
        run['agentTask'] = {'instruction': f'Answer with the word {word}. '
                           f'Write a JSON object mapping {task!r} to your answer in $ORBIT_OUTPUT/answers.json. '
                           'Do not report a score. The separate benchmark grader decides correctness.',
                           'input': {'kind': 'text', 'questions': [{'id': task, 'prompt': f'Answer with the word {word}.'}]}}
    else:
        raise ValueError('control requires a candidate method or a calibration control')
    return {'spec': run}


def verify(req):
    run = spec(req)
    run['command'] = ['python', '/private/grader.py', req['trial']['task']]
    run['mounts'] = [mount(HERE / 'grader.py', '/private/grader.py'), mount(req['solve']['output'], '/submission')]
    return {'spec': run}


def score(req):
    try:
        result = json.loads((Path(req['verify']['output'])/'result.json').read_text())
        if result['task'] != req['trial']['task'] or result.get('invalid'):
            raise ValueError(result.get('error', 'mismatched grader result'))
        if type(result['score']) is not int or result['score'] not in (0, 1):
            raise ValueError('grader did not return a binary score')
        return valid(result['score'], review={'files': [
            {'label': 'Candidate answers', 'phase': 'solve', 'path': 'answers.json', 'kind': 'json'},
            {'label': 'Benchmark grading', 'phase': 'verify', 'path': 'result.json', 'kind': 'json'}]})
    except (OSError, ValueError, TypeError, KeyError) as exc:
        return invalid('scorer_error', str(exc))


if __name__ == '__main__':
    sys.exit(main(tasks, solve, verify, score))
