"""FlashRSI text Worker for a pinned DSH headless profile on Linux."""
import asyncio
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

from flashrsi.core import Agent, Trajectory


def receipt(directory, model):
    sessions = list((directory / "sessions").glob("*/*/session.v4.jsonl.zstd"))
    if len(sessions) != 1 or sessions[0].is_symlink():
        raise ValueError("DSH did not create a unique session")
    events = subprocess.check_output(["zstd", "-qdc", sessions[0]])
    usage = {"input_tokens": 0, "output_tokens": 0}
    complete = False
    models = set()
    for line in events.splitlines():
        event = json.loads(line)
        data = event.get("data")
        if event["type"] == "request/context":
            models.add(data["model"])
        if event["type"] == "assistant/message":
            usage["input_tokens"] += data["usage"]["inputTokens"]
            usage["output_tokens"] += data["usage"]["outputTokens"]
        if event["type"] == "turn/end":
            complete = data["reason"]["kind"] == "completed"
    if not complete or models != {model} or usage["input_tokens"] <= 0:
        raise ValueError("Incomplete DSH turn or unexpected model")
    return usage


class DshWorker(Agent):
    """OPRO and GEPA use ask(). Each call gets a blank workspace and private profile."""

    name = "dsh"
    description = "DSH headless instruction optimizer"

    async def _run(self, prompt, working_dir=None):
        if working_dir is not None:
            raise ValueError("This Worker accepts text requests only")
        profile = Path(os.environ["DSH_SEED_HOME"]).resolve(strict=True)
        cli = Path(os.environ["DSH_PACKAGE_ROOT"]).resolve(strict=True)
        key = os.environ["DEEPSEEK_API_KEY"]
        if not key or (profile / "sessions").exists() or not (cli / "lib/bin.js").is_file():
            raise ValueError("Provide a fresh DSH profile, a scoped relay key and the CLI package")
        text = self.config.get("_worker_system_prompt", "") + "\n\n" + prompt
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "work").mkdir()
            (root / "home").mkdir()
            shutil.copytree(profile, root / "dsh")
            child = await asyncio.create_subprocess_exec(
                "bwrap", "--die-with-parent", "--new-session",
                "--unshare-pid", "--unshare-ipc", "--unshare-uts",
                "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
                "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
                "--ro-bind", "/etc/ssl", "/etc/ssl", "--ro-bind", "/etc/hosts", "/etc/hosts",
                "--ro-bind", "/etc/passwd", "/etc/passwd", "--proc", "/proc", "--dev", "/dev",
                "--tmpfs", "/tmp", "--ro-bind", str(cli), "/dshcli",
                "--bind", str(root / "work"), "/work", "--chdir", "/work",
                "--bind", str(root / "home"), "/home/runner",
                "--bind", str(root / "dsh"), "/dsh",
                "/usr/bin/node", "/dshcli/lib/bin.js", "--profile", "headless", "-",
                env={"HOME": "/home/runner", "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8",
                     "DSH_HOME": "/dsh", "DEEPSEEK_API_KEY": key},
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )
            try:
                output, _ = await asyncio.wait_for(child.communicate(text.encode()), timeout=360)
            finally:
                if child.returncode is None:
                    child.kill()
                    await child.wait()
            if child.returncode or not output.strip() or key.encode() in output:
                raise RuntimeError("DSH failed or returned unsafe output")
            usage = await asyncio.to_thread(receipt, root / "dsh", self.config.llm.model_name)
            return Trajectory(output=output.decode().strip(), usage=usage)
