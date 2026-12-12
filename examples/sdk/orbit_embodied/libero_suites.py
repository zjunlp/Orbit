"""LIBERO suite identities shared by registration tools and the native driver."""

SUITES = ("libero_spatial", "libero_object", "libero_goal", "libero_10")
LABELS = {"libero_spatial": "spatial", "libero_object": "object", "libero_goal": "goal",
          "libero_10": "long", "libero_90": "90"}
HORIZONS = {"libero_spatial": 220, "libero_object": 280, "libero_goal": 300,
            "libero_10": 520, "libero_90": 400}


def lifelong_conditions(suite):
    return {"id": "libero-lifelong/1", "horizons": {suite: 600},
            "environment": {"kind": "libero", "suite": suite, "protocol": "lifelong", "environmentSeed": 10000}}


def benchmark_name(suite, *, oft=False):
    prefix = "libero-oft" if oft else "libero"
    suffix = "" if suite == "libero_spatial" else "-" + LABELS[suite]
    return prefix + suffix + "-native"


def verify_libero_controls(controls, settling, horizon, *, lifelong):
    expected = [0.0] * 7 if lifelong else [0.0] * 6 + [-1.0]
    if any(row["action"] != expected for row in settling):
        raise ValueError("LIBERO settle controls differ from the reference")
    for i, row in enumerate(controls, 1):
        success = row["nativeSuccess"]
        if (type(success) is not bool or row["terminated"] is not success
                or (i == len(controls)) != (success or i == horizon)):
            raise ValueError("LIBERO must stop at the first native done or the declared horizon")
