"""Exercise gateway observation with synthetic headers and a deterministic monotonic clock."""

import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "examples/rsi/workspace"))
from gateway_timing import GATEWAY_MS, REQUEST_ID, GatewayTiming, LoadSamples, cache_percent

ID = "0123456789abcdef" * 2


class GatewayTimingTest(unittest.TestCase):
    def test_dispatch_samples_are_scoped_fresh_and_sanitized(self):
        samples = LoadSamples()
        with patch("gateway_timing.time.monotonic", side_effect=[1, 2, 3, 4, 17]):
            samples.observe("a", running=3, waiting=0, kvCachePct=39.75, gpuPct=14)
            samples.observe("b", running=17)
            timer = GatewayTiming({REQUEST_ID: ID}, endpoint="a", samples=samples)
            samples.observe("a", waiting=400, gpuPct=123)
            self.assertEqual(samples.at_dispatch("a"), {})
        timer.finish()
        timer.completion({"prompt_tokens": 23, "completion_tokens": 0, "other": "private"},
                         {"X-Orbit-TTFT-Ms": "0", "X-Orbit-TPOT-Ms": "nan"})
        headers = timer.response_headers()
        self.assertEqual(headers["X-Orbit-Running"], "3")
        self.assertEqual(headers["X-Orbit-Waiting"], "0")
        self.assertEqual(headers["X-Orbit-Input-Tokens"], "23")
        self.assertEqual(headers["X-Orbit-Output-Tokens"], "0")
        self.assertEqual(headers["X-Orbit-Endpoint"], "a")
        self.assertNotIn("X-Orbit-TPOT-Ms", headers)
        self.assertNotIn("private", str(headers))
        self.assertEqual(timer.log_fields()["gpuPct"], 14)
        self.assertEqual(timer.log_fields()["kvCachePct"], 39.75)
        self.assertNotIn("endpoint", GatewayTiming({REQUEST_ID: ID}, endpoint="bad/name").log_fields())

    def test_cache_gauges(self):
        self.assertEqual(cache_percent('vllm:kv_cache_usage_perc{engine="0"} 0.42'), 42)
        self.assertEqual(cache_percent('vllm:gpu_cache_usage_perc 2.8e-1'), 28)
        self.assertIsNone(cache_percent('vllm:kv_cache_usage_perc 1.01'))
        self.assertIsNone(cache_percent('vllm:kv_cache_usage_perc 0.7\nvllm:kv_cache_usage_perc 0.8'))

    def test_completed_body_fixes_duration_and_never_echoes_other_fields(self):
        incoming = {REQUEST_ID.lower(): ID, "Unrelated": "private"}
        with patch("gateway_timing.time.monotonic_ns", side_effect=[2_000_000, 28_999_999]):
            timer = GatewayTiming(incoming)
            timer.finish()
            timer.finish()
            self.assertEqual(timer.response_headers(), {REQUEST_ID: ID, GATEWAY_MS: "26"})
            self.assertEqual(timer.log_fields(), {
                "requestId": ID, "gatewayMs": 26, "gatewayComplete": True,
            })
        self.assertEqual(incoming, {REQUEST_ID.lower(): ID, "Unrelated": "private"})

    def test_untrusted_or_ambiguous_ids_are_optional(self):
        for value in ["", "bad", ID.upper(), ID + "\n", ID + ID, ID[:31], None, "０" * 32]:
            with self.subTest(value=value):
                timer = GatewayTiming({REQUEST_ID: value})
                timer.finish()
                self.assertEqual(timer.response_headers(), {})
                self.assertEqual(timer.log_fields(), {})
        for headers in [{}, {REQUEST_ID: ID, REQUEST_ID.lower(): ID}]:
            timer = GatewayTiming(headers)
            self.assertEqual(timer.response_headers(), {})
            self.assertEqual(timer.log_fields(), {})

    def test_interrupted_transfer_is_marked_incomplete(self):
        with patch("gateway_timing.time.monotonic_ns", side_effect=[0, 33_000_000]):
            timer = GatewayTiming({REQUEST_ID: ID})
            self.assertEqual(timer.response_headers(), {REQUEST_ID: ID})
            self.assertEqual(timer.log_fields(), {
                "requestId": ID, "gatewayMs": 33, "gatewayComplete": False,
            })

    def test_submillisecond_success_is_distinct_from_interruption(self):
        with patch("gateway_timing.time.monotonic_ns", side_effect=[0, 300_000]):
            timer = GatewayTiming({REQUEST_ID: ID})
            timer.finish()
            self.assertEqual(timer.response_headers()[GATEWAY_MS], "0")
            self.assertTrue(timer.log_fields()["gatewayComplete"])


if __name__ == "__main__":
    unittest.main()
