"""Compatibility entry point for configurations predating orbit_rsi."""


async def create_evaluator(options, *, benchmark_config):
    from orbit_rsi.flashrsi import create_evaluator as factory
    return await factory(options, benchmark_config=benchmark_config)
