"""Offline test doubles for Target/Worker/data; the OPRO algorithm stays native."""
from dataclasses import replace
import importlib
import sys
from types import MappingProxyType
from flashrsi.core import Agent, Task, Trajectory
from flashrsi.benchmarks.searchqa import SearchQA


from .control import Target, Worker, ContextTarget


class Questions(SearchQA):
    name = "orbit_questions"

    def load(self):
        if self._splits is None:
            tasks = tuple(Task(f"q{i}", f"Answer with the word {word}.", word,
                               metadata={"answers": [word]})
                          for i, word in enumerate(("alpha", "beta", "gamma")))
            self._tasks_by_id = {t.task_id: t for t in tasks}
            self._splits = MappingProxyType({"train": tasks[:2], "dev": tasks[2:], "test": tasks[2:]})
        return self._splits


class ContextQuestions(Questions):
    name = "searchqa"

    def load(self):
        splits = super().load()
        self._splits = MappingProxyType({key: tuple(replace(task, env="supplied_context")
                                                   for task in tasks) for key, tasks in splits.items()})
        return self._splits


def main():
    from flashrsi import runner
    from flashrsi.cli import main as cli
    runner._AGENTS[Target.name] = Target
    runner._AGENTS[Worker.name] = Worker
    runner._BENCHMARKS[Questions.name] = Questions
    if "--supplied-context" in sys.argv:
        sys.argv.remove("--supplied-context")
        runner._AGENTS[ContextTarget.name] = ContextTarget
        runner._BENCHMARKS[ContextQuestions.name] = ContextQuestions
    return cli()


if __name__ == "__main__":
    # Keep the Target importable in a separate Run instead of binding __main__.
    main = importlib.import_module(f"{__package__}.fixture").main
    raise SystemExit(main())
