"""agentgraph.fallback: size tiers, model-failure words, same-tier cross-provider fallbacks and council seats."""
import unittest

from agentgraph import fallback

OPUS, FABLE, SONNET, HAIKU = ("anthropic/claude-opus-5-5", "anthropic/claude-fable-5-2", "anthropic/claude-sonnet-5-5",
                              "anthropic/claude-haiku-5-5")
SOL, SOL_FAST, ASTRA, GPT61, LUNA = ("openai/gpt-6.2-sol", "openai/gpt-6.2-sol-fast", "openai/gpt-6.2-astra", "openai/gpt-6.1",
                                     "openai/gpt-6-luna")
CARBON, NEON, FLASH, FLASH_LITE = ("google/gemini-4-carbon", "google/gemini-4-neon", "google/gemini-3.5-flash",
                                   "google/gemini-3.5-flash-lite")


class TierTests(unittest.TestCase):
    def test_every_named_model_has_its_tier_and_provider(self):
        cases = {
            OPUS: ("heavy", "anthropic"), FABLE: ("heavy", "anthropic"), SOL: ("heavy", "openai"),
            SOL + "#xhigh": ("heavy", "openai"), ASTRA: ("heavy", "openai"), CARBON: ("heavy", "google"),
            NEON + "#high": ("heavy", "google"), NEON + "#xhigh": ("heavy", "google"),
            SONNET: ("mid", "anthropic"), SOL_FAST: ("mid", "openai"), NEON: ("mid", "google"),
            NEON + "#medium": ("mid", "google"), GPT61: ("mid", "openai"),
            HAIKU: ("fast", "anthropic"), LUNA: ("fast", "openai"), "luna": ("fast", "openai"),
            FLASH: ("fast", "google"), FLASH_LITE: ("fast", "google"), "flash": ("fast", "google"),
        }
        for spec, (tier, provider) in cases.items():
            found = fallback.tier_of(spec)
            self.assertEqual((found.tier, found.provider), (tier, provider), spec)

    def test_variant_and_unknown_models(self):
        found = fallback.tier_of(SOL + "#XHigh")
        self.assertEqual((found.model, found.variant), (SOL, "xhigh"))
        self.assertEqual(fallback.tier_of(SOL_FAST + "#xhigh").tier, "heavy")  # an xhigh Sol is a heavy one
        self.assertEqual(fallback.tier_of("openai/gpt-6.2-sol-ultrafast").tier, "mid")
        self.assertEqual(fallback.tier_of("anthropic/claude-opus-5-5-fast").tier, "heavy")
        unknown = fallback.tier_of("acme/thing-1")
        self.assertEqual((unknown.tier, unknown.provider), (None, "other"))
        self.assertEqual(fallback.tier_of("opencode/claude-haiku-5-5").provider, "anthropic")  # read by its family

    def test_mini_and_nano_are_whole_tokens_only(self):
        for spec in ("google/gemini-3-pro", "google/gemini-5-ultra", "google/gemini-9"):
            self.assertIsNone(fallback.tier_of(spec).tier, spec)  # "gemini" holds "mini"
        for spec in ("openai/gpt-5-mini", "openai/gpt-5-nano", "openai/mini_2", "acme/nano"):
            self.assertEqual(fallback.tier_of(spec).tier, "fast", spec)


class FailureTests(unittest.TestCase):
    def test_model_failures_are_named(self):
        cases = {
            "Weekly token cap reached for gpt-6.2-sol": "weekly_cap", "API usage limit exceeded, try again Monday": "weekly_cap",
            "You have hit your usage limit": "weekly_cap", "usage_limit_reached": "weekly_cap",
            "usage limit reached for this week": "weekly_cap",
            "error: request_refused": "weekly_cap", "token cap hit": "weekly_cap",
            "HTTP 429": "rate_limit", "Rate limit exceeded": "rate_limit", "Too Many Requests": "rate_limit",
            "insufficient_quota": "rate_limit", "rate-limited": "rate_limit", "429 too many requests": "rate_limit",
            "error 429": "rate_limit", "quota exceeded for this project": "rate_limit",
            "ProviderModelNotFoundError: claude-x": "unavailable", "rate_limit_error": "rate_limit",
            "Model unavailable: openai/gpt-6-luna": "unavailable", "model gpt-9 not found": "unavailable",
            "overloaded_error": "unavailable", "503 Service Unavailable": "unavailable", "status 529": "unavailable",
        }
        for text, reason in cases.items():
            self.assertEqual(fallback.is_model_failure(text), (True, reason), text)

    def test_task_failures_never_swap_the_model(self):
        for text in ("AssertionError: 3 != 4", "SyntaxError: invalid syntax", "FAILED (failures=2)", "Traceback ...",
                     "test_rate_limiter_returns_4290 failed", "", None, "blocked_service_tier", "auth header is required",
                     "the model returned 4010 tokens", "cancelled by user", "KeyboardInterrupt",
                     "expected 429 items, got 3", "assert len(rows) == 503", "test_x.py FAILED: 503 != 500",
                     "TypeError: 529 is not iterable", "AssertionError: quota must be positive",
                     "accurate limit", "generate limit", "separate limit", "memory usage over limit", "disk usage limit",
                     "disk usage limit exceeded on /tmp",
                     "model.py not found", "models/x.json not found", "FileNotFoundError: model.json not found"):
            self.assertEqual(fallback.is_model_failure(text), (False, ""), text)

    def test_a_cancellation_exit_code_wins(self):
        self.assertEqual(fallback.is_model_failure("429 too many requests", 130), (False, ""))
        self.assertEqual(fallback.is_model_failure("429 too many requests", 1), (True, "rate_limit"))


class FallbackTests(unittest.TestCase):
    def test_a_capped_openai_model_tries_anthropic_and_google_first(self):
        for spec in (SOL, SOL_FAST, LUNA, "openai/gpt-6.2-sol#xhigh"):
            chain = fallback.fallbacks_for(spec)
            providers = [fallback.provider_of(item) for item in chain]
            self.assertTrue(chain, spec)
            first_openai = providers.index("openai") if "openai" in providers else len(providers)
            self.assertTrue(set(providers[:first_openai]) <= {"anthropic", "google"}, (spec, chain))
            self.assertGreaterEqual(first_openai, 2, (spec, chain))  # both other providers come before any openai model
            for item in chain:
                self.assertEqual(fallback.tier_of(item).tier, fallback.tier_of(spec).tier, (spec, item))

    def test_fast_tier_chain_and_round_robin(self):
        self.assertEqual(fallback.fallbacks_for(LUNA), [HAIKU, FLASH, FLASH_LITE])
        self.assertEqual(fallback.fallbacks_for(HAIKU), [LUNA, FLASH, FLASH_LITE])
        self.assertEqual(fallback.fallbacks_for(SOL)[:3], [OPUS, CARBON, FABLE])

    def test_exclude_providers_and_models_and_the_available_list(self):
        self.assertEqual(fallback.fallbacks_for(LUNA, exclude=("anthropic",)), [FLASH, FLASH_LITE])
        self.assertEqual(fallback.fallbacks_for(LUNA, exclude=("openai", HAIKU)), [FLASH, FLASH_LITE])
        self.assertEqual(fallback.fallbacks_for(LUNA, exclude="google"), [HAIKU])
        self.assertEqual(fallback.fallbacks_for(LUNA, exclude=("anthropic", "google")), [])
        self.assertEqual(fallback.fallbacks_for(LUNA, available=[FLASH_LITE, HAIKU + "#high"]), [HAIKU, FLASH_LITE])
        self.assertEqual(fallback.fallbacks_for("acme/thing-1"), [])
        self.assertNotIn(LUNA, fallback.fallbacks_for("luna"))  # a short name is the same model

    def test_the_effort_variant_is_carried_when_the_target_takes_it(self):
        chain = fallback.fallbacks_for(SOL + "#xhigh")
        self.assertEqual(chain[:2], [OPUS + "#high", CARBON + "#xhigh"])
        self.assertIn(NEON + "#xhigh", chain)
        self.assertEqual(fallback.fallbacks_for(OPUS + "#max")[:2], [SOL + "#xhigh", CARBON + "#xhigh"])
        self.assertIn(NEON + "#high", fallback.fallbacks_for(SOL))  # neon stays pinned high in the heavy tier
        mid = fallback.fallbacks_for(SONNET + "#high")
        self.assertIn(NEON, mid)  # never neon#high in the mid tier: that would be a heavy model
        self.assertNotIn(NEON + "#high", mid)
        self.assertEqual(fallback.fallbacks_for(SOL_FAST + "#medium")[0], SONNET)  # Anthropic has no medium: dropped


class BareSameTierTests(unittest.TestCase):
    """For a caller that can pass only `--model provider/model`: bare models, each in the tier as sent."""

    def test_heavy_never_falls_back_to_a_bare_neon(self):
        for spec in (SOL, SOL + "#xhigh", OPUS, OPUS + "#max", CARBON, NEON + "#high", ASTRA, FABLE):
            chain = fallback.fallbacks_for(spec, bare_same_tier=True)
            self.assertTrue(chain, spec)
            self.assertNotIn(NEON, chain, spec)
            for item in chain:
                self.assertNotIn("#", item, (spec, item))
                self.assertEqual(fallback.tier_of(item).tier, "heavy", (spec, item))
        self.assertEqual(fallback.fallbacks_for(SOL + "#xhigh", bare_same_tier=True), [OPUS, CARBON, FABLE, ASTRA])
        self.assertEqual(fallback.fallbacks_for(NEON + "#high", bare_same_tier=True), [OPUS, SOL, FABLE, ASTRA, CARBON])

    def test_mid_and_fast_chains_are_bare(self):
        self.assertEqual(fallback.fallbacks_for(SONNET + "#high", bare_same_tier=True), [SOL_FAST, NEON, GPT61])
        self.assertEqual(fallback.fallbacks_for(LUNA, bare_same_tier=True, exclude=("anthropic",)), [FLASH, FLASH_LITE])
        self.assertIn(NEON + "#high", fallback.fallbacks_for(SOL))  # without the flag the variant is still proposed


class SeatTests(unittest.TestCase):
    def test_thirty_seats_with_one_model_capped(self):
        self.assertEqual(fallback.rebalance_seats(30, [HAIKU, LUNA, FLASH], failed_models=(LUNA,)), {HAIKU: 15, FLASH: 15})

    def test_remainder_order_short_names_and_all_failed(self):
        self.assertEqual(fallback.rebalance_seats(31, [HAIKU, LUNA, FLASH]), {HAIKU: 11, LUNA: 10, FLASH: 10})
        self.assertEqual(fallback.rebalance_seats(30, ["haiku", "luna", "flash"], failed_models=[LUNA + "#high"]),
                         {"haiku": 15, "flash": 15})
        self.assertEqual(fallback.rebalance_seats(30, [HAIKU, LUNA], failed_models=(HAIKU, LUNA)), {})
        self.assertEqual(fallback.rebalance_seats(0, [HAIKU]), {})
        self.assertEqual(fallback.rebalance_seats(30, []), {})
        self.assertEqual(sum(fallback.rebalance_seats(30, [HAIKU, LUNA, FLASH, HAIKU]).values()), 30)


if __name__ == "__main__":
    unittest.main()
