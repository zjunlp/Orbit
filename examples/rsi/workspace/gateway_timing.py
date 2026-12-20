"""Optional request correlation and upstream timing for non-streaming model gateways.

Construct one timer immediately before forwarding the request. Call finish() as soon
as the entire upstream body is read, even on HTTP errors. Merge response_headers()
only into the downstream response, and log_fields() into the gateway's final record.
"""

import math
import re
import time
from collections.abc import Mapping

REQUEST_ID = "X-Orbit-Request-Id"
GATEWAY_MS = "X-Orbit-Gateway-Ms"


FIELDS = {
    "endpoint": "Endpoint", "inputTokens": "Input-Tokens", "outputTokens": "Output-Tokens",
    "running": "Running", "waiting": "Waiting", "kvCachePct": "KV-Cache-Pct", "gpuPct": "GPU-Pct",
    "ttftMs": "TTFT-Ms", "tpotMs": "TPOT-Ms",
}


def _valid(value, high):
    return type(value) in (int, float) and 0 <= value <= high and math.isfinite(value)


def cache_percent(metrics):
    """vLLM reports a ratio. Never add across replicas."""
    for name in ("kv_cache_usage_perc", "gpu_cache_usage_perc"):
        matches = re.findall(r"^vllm:" + name + r"(?:\{[^}]*\})?\s+([0-9.e+-]+)", metrics, re.M)
        if matches:
            try:
                ratio = float(matches[0])
            except ValueError:
                return None
            if len(matches) == 1 and _valid(ratio, 1):
                return round(ratio * 100, 4)
            return None
    return None


class LoadSamples:
    """Independent sample freshness for the inference server and device."""
    def __init__(self, ttl=12):
        self.ttl = ttl
        self.samples = {}

    def observe(self, endpoint, **readings):
        now = time.monotonic()
        for key, value in readings.items():
            if key in ("running", "waiting") and type(value) is int and 0 <= value < 2**31:
                self.samples[endpoint, key] = (now, value)
            if key in ("kvCachePct", "gpuPct") and _valid(value, 100):
                self.samples[endpoint, key] = (now, value)

    def at_dispatch(self, endpoint):
        now = time.monotonic()
        return {key: value for (name, key), (at, value) in self.samples.items()
                if name == endpoint and 0 <= now - at <= self.ttl}


class GatewayTiming:
    def __init__(self, headers: Mapping[str, str], *, endpoint=None, samples=None):
        # Iterating items also exposes duplicate fields on aiohttp multidicts.
        values = [value for name, value in headers.items() if name.lower() == REQUEST_ID.lower()]
        self.request_id = None
        if len(values) == 1 and isinstance(values[0], str) and re.fullmatch("[0-9a-f]{32}", values[0]):
            self.request_id = values[0]
        self._fields = {}
        if isinstance(endpoint, str) and re.fullmatch("[A-Za-z0-9][A-Za-z0-9_.-]{0,31}", endpoint):
            self._fields["endpoint"] = endpoint
            if samples is not None:
                self._fields.update(samples.at_dispatch(endpoint))
        self._duration_ms = None
        self._start_ns = time.monotonic_ns()

    def _elapsed_ms(self) -> int:
        return max(0, (time.monotonic_ns() - self._start_ns) // 1_000_000)

    def finish(self) -> None:
        if self._duration_ms is None:
            self._duration_ms = self._elapsed_ms()

    def completion(self, usage, headers=None):
        """Accept per-response values only. No inference from aggregate gauges."""
        if self._duration_ms is None:
            return
        if isinstance(usage, Mapping):
            for key, field in (("prompt_tokens", "inputTokens"), ("completion_tokens", "outputTokens")):
                value = usage.get(key)
                if type(value) is int and 0 <= value < 2**31:
                    self._fields[field] = value
        for key in ("ttftMs", "tpotMs"):
            raw = (headers or {}).get("X-Orbit-" + FIELDS[key])
            if not isinstance(raw, str) or len(raw) > 32:
                continue
            try:
                value = float(raw)
            except ValueError:
                continue
            if _valid(value, self._duration_ms + 1):
                self._fields[key] = value

    def response_headers(self) -> dict[str, str]:
        if self.request_id is None:
            return {}
        result = {REQUEST_ID: self.request_id}
        if self._duration_ms is not None:
            result[GATEWAY_MS] = str(self._duration_ms)
        result.update({"X-Orbit-" + FIELDS[key]: str(value) for key, value in self._fields.items()})
        return result

    def log_fields(self) -> dict:
        if self.request_id is None:
            return {}
        complete = self._duration_ms is not None
        return {
            "requestId": self.request_id,
            "gatewayMs": self._duration_ms if complete else self._elapsed_ms(),
            "gatewayComplete": complete,
            **self._fields,
        }
