"""Compatibility entry point for configurations predating orbit_rsi."""


def create_provider(options):
    from orbit_rsi.harnessgrad import create_provider as factory
    return factory(options)
