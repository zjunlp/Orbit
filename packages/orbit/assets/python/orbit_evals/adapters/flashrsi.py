"""Lazy FlashRSI evaluation factory; importing the SDK needs no framework dependency."""

import asyncio

from orbit_evals import EvaluationClient
from orbit_evals.candidate_flashrsi import plain
from ._binding import selected_agent


async def create_evaluator(options, *, benchmark_config):
    from ._flashrsi import FlashRSIBenchmark

    options = plain(options)
    allowed = {
        "work_root",
        "harness",
        "bundle_from",
        "orbit",
        "folder",
        "credential_env",
        "command",
        "env",
        "pass_env",
        "mounts",
    }
    if set(options) - allowed:
        raise ValueError(
            f"unknown FlashRSI evaluation options: {sorted(set(options) - allowed)}"
        )
    client = EvaluationClient(
        work_root=options["work_root"],
        orbit=options.get("orbit", ("orbit",)),
        folder=options.get("folder", ""),
    )
    try:
        catalog = await asyncio.to_thread(client.catalog, benchmark_config["name"], agent=selected_agent(options))
        return FlashRSIBenchmark(options, benchmark_config, client, catalog)
    except BaseException:
        await asyncio.to_thread(client.close)
        raise
