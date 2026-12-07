"""Importable offline Target and Worker controls; no model calls."""

import re

from flashrsi.core import Agent, Trajectory


class Target(Agent):
    name = "orbit_control"
    instruction_file = "instructions.md"
    _container_dependencies = ()

    async def _run(self, prompt, working_dir=None):
        text = (self.files_dir / self.instruction_file).read_text()
        output = (
            re.search(r"word ([a-z]+)", prompt)[1] if "requested word" in text else ""
        )
        return Trajectory(
            output=output, usage={"calls": 0, "input_tokens": 0, "output_tokens": 0}
        )


class Worker(Agent):
    name = "orbit_worker_control"

    async def _run(self, prompt, working_dir=None):
        return Trajectory(
            output="<INS>Return the requested word.</INS>", usage={"calls": 0}
        )
