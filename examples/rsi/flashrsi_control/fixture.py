"""Offline Agent doubles; native OPRO calls the configured benchmark provider."""

import importlib

from .control import Target, Worker


def main():
    from flashrsi import runner
    from flashrsi.cli import main as cli

    runner._AGENTS[Target.name] = Target
    runner._AGENTS[Worker.name] = Worker
    return cli()


if __name__ == "__main__":
    raise SystemExit(importlib.import_module(f"{__package__}.fixture").main())
