"""Solve-only bridge from Orbit's candidate request to a HarnessGrad entrypoint."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


def candidate_environment(candidate, state):
    settings = json.loads((candidate / '_orbit_harnessgrad_config.json').read_text())
    if settings.get('schema') != 'orbit.harnessgrad-configuration/1':
        raise ValueError('unsupported HarnessGrad candidate configuration')
    credentials = {}
    for name, reference in settings['credential_env'].items():
        if reference not in os.environ:
            raise ValueError('candidate credential reference is unavailable: ' + reference)
        credentials[name] = os.environ[reference]
    environment = {name: value for name, value in os.environ.items()
                   if not name.startswith('HG_AGENT_')}
    for name, value in settings['env'].items():
        if value is None:
            environment.pop(name, None)
        else:
            environment[name] = value
    environment.update(credentials)
    environment['HARNESSGRAD_STATE'] = str(state)
    return environment


def main():
    request = json.loads(Path(os.environ['ORBIT_CANDIDATE_TASK']).read_text())
    if request.get('schema') != 'orbit.candidate/1':
        raise ValueError('unsupported Orbit candidate request')
    candidate = Path(__file__).resolve().parent
    manifest = json.loads((candidate / 'harness.json').read_text())
    entry = (candidate / manifest['entrypoint']).resolve()
    if not entry.is_relative_to(candidate) or not entry.is_file():
        raise ValueError('candidate entrypoint must be a source file')
    expected_python = (manifest.get('runtime') or {}).get('python')
    if expected_python and expected_python != f'{sys.version_info.major}.{sys.version_info.minor}':
        raise ValueError('prepared Python interpreter does not match the candidate runtime declaration')
    workdir = Path(request['workdir'])
    output = Path(os.environ['ORBIT_OUTPUT'])
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='orbit-hg-task-') as directory:
        task = Path(directory) / 'task.json'
        task.write_text(json.dumps({'task_id': request['task_id'], 'goal': request['instruction'],
                                   'input': request['input']}))
        state = Path(directory) / 'state'
        state.mkdir()
        environment = candidate_environment(candidate, state)
        try:
            return subprocess.run([sys.executable, str(entry), '--task', str(task),
                                   '--workdir', str(workdir)], cwd=workdir,
                                  env=environment, check=False).returncode
        finally:
            trace = workdir / 'trace.jsonl'
            if trace.is_file() and not trace.is_symlink():
                shutil.copyfile(trace, output / 'candidate-trace.jsonl')


if __name__ == '__main__':
    raise SystemExit(main())
