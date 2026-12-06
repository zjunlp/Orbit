"""Importable offline Target and Worker controls; no model calls."""
import re
from dataclasses import replace
import os
from urllib.error import HTTPError
from urllib.request import urlopen
from flashrsi.core import Agent, Trajectory


class Target(Agent):
    name = "orbit_control"
    instruction_file = "instructions.md"
    _container_dependencies = ()

    async def _run(self, prompt, working_dir=None):
        text = (self.files_dir / self.instruction_file).read_text()
        output = re.search(r"word ([a-z]+)", prompt)[1] if "requested word" in text else ""
        return Trajectory(output=output, usage={"calls": 0, "input_tokens": 0, "output_tokens": 0})


class Worker(Agent):
    name = "orbit_worker_control"

    async def _run(self, prompt, working_dir=None):
        return Trajectory(output="<INS>Return the requested word.</INS>", usage={"calls": 0})


class ContextTarget(Target):
    name = "orbit_context_control"

    async def _run(self, prompt, working_dir=None):
        assert os.environ.get("HTTP_PROXY") == "http://model-egress:8080"
        assert str(working_dir) == "/task"
        try:
            urlopen("http://not-a-model.invalid/control", timeout=5)
            raise AssertionError("native model-only proxy allowed an unrelated origin")
        except HTTPError as exc:
            assert exc.code == 403, exc
        result = await super()._run(prompt, working_dir)
        return replace(result, messages=({"type": "OfflineBoundaryControl",
                         "disallowed_origin_status": 403, "working_dir": str(working_dir)},))
