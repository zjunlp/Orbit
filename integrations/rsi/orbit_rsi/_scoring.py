"""Explicit fitness scaling for the framework adapters. Orbit reports stay in benchmark units."""
import math

from orbit_evals import EvaluationError


def score_range(catalog, name, scale):
    if scale == "native":
        return None
    if scale != "unit":
        raise ValueError("score_scale must be 'native' or 'unit'")
    if name == "score":
        return (0, 100)
    bounds = next((m.get("range") for m in catalog.get("metrics", ()) if m["name"] == name), None)
    if (not isinstance(bounds, (tuple, list)) or len(bounds) != 2
            or not all(type(x) in (int, float) and math.isfinite(x) for x in bounds)
            or not bounds[0] < bounds[1] or not math.isfinite(bounds[1] - bounds[0])):
        raise ValueError("unit scaling requires a declared metric range")
    return tuple(bounds)


def fitness(value, bounds):
    if bounds is None:
        return value
    low, high = bounds
    if type(value) not in (int, float) or not low <= value <= high:
        raise EvaluationError("official score falls outside its declared range")
    return (value - low) / (high - low)
