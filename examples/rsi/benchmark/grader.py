"""Benchmark-owned private grader; candidate self-reported scores are ignored."""
import json
import os
from pathlib import Path
import sys


def grade(task, directory):
    path = directory / 'answers.json'
    if not path.exists():
        return 0
    if path.is_symlink() or path.stat().st_size > 65536:
        return 0
    try:
        answers = json.loads(path.read_text())
        expected = {'word-alpha': 'alpha', 'word-beta': 'beta', 'word-gamma': 'gamma'}[task]
        return int(isinstance(answers, dict) and answers.get(task) == expected)
    except (ValueError, UnicodeError):
        return 0


if __name__ == '__main__':
    task = sys.argv[1]
    try:
        result = {'task': task, 'score': grade(task, Path('/submission')), 'invalid': False}
    except Exception as exc:
        result = {'task': task, 'invalid': True, 'error': str(exc)}
    Path(os.environ['ORBIT_OUTPUT'], 'result.json').write_text(json.dumps(result))
