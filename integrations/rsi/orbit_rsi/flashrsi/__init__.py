"""Lazy FlashRSI evaluation factory; importing the SDK needs no framework dependency."""

import asyncio

from orbit_evals import EvaluationClient

from .._binding import selected_agent
from .candidate import plain


async def create_evaluator(options, *, benchmark_config):
    from .provider import FlashRSIBenchmark

    options = plain(options)
    allowed = {
        "work_root",
        "harness",
        "bundle_from",
        "bundle_scope",
        "orbit",
        "folder",
        "score_scale",
        "scheduling",
        "credential_env",
        "command",
        "env",
        "pass_env",
        "mounts",
    }
    if set(options) - allowed:
        raise ValueError(f"unknown FlashRSI evaluation options: {sorted(set(options) - allowed)}")
    if not options.get("work_root"):
        raise ValueError("FlashRSI requires an evaluation work_root")
    client = EvaluationClient(
        work_root=options["work_root"],
        orbit=options.get("orbit", ("orbit",)),
        folder=options.get("folder", ""),
    )
    try:
        catalog = await asyncio.to_thread(
            client.catalog, benchmark_config["name"], agent=selected_agent(options)
        )
        return FlashRSIBenchmark(options, benchmark_config, client, catalog)
    except BaseException:
        await asyncio.to_thread(client.close)
        raise
