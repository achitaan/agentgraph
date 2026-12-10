"""Same-tier, cross-provider model fallback: when a model cannot answer (a weekly cap, a rate limit, a model that is
unavailable), swap to a model of a similar size from another provider first.

- `tier_of(spec)`: the size tier (`heavy`, `mid`, `fast`, or None when unknown) and the provider (`anthropic`,
  `openai`, `google`, `other`) of a `provider/model[#variant]` string.
- `is_model_failure(text, exit_code)`: `(retryable, reason)`, reason `weekly_cap`, `rate_limit` or `unavailable`;
  `(False, "")` for anything else (a failing test, a syntax error, a cancellation), so a real task failure never
  silently swaps the model.
- `fallbacks_for(spec, exclude=, available=)`: the same-tier alternatives, other providers first (round robin over
  them), the same provider's other models last; a requested effort variant is carried over when the target takes it.
- `rebalance_seats(total, models, failed_models=)`: a council's seats spread evenly over its healthy models.

Standard library only; nothing here reads a file or the network."""
from __future__ import annotations

import re
from typing import NamedTuple

TIERS = ("heavy", "mid", "fast")
PROVIDERS = ("anthropic", "openai", "google")
# The fallback targets of each tier, by provider, in order of preference. A pinned variant keeps a model in its tier.
REGISTRY = {
    "heavy": {
        "anthropic": ("anthropic/claude-opus-5-5", "anthropic/claude-fable-5-2"),
        "openai": ("openai/gpt-6.2-sol", "openai/gpt-6.2-astra"),
        "google": ("google/gemini-4-carbon", "google/gemini-4-neon#high"),
    },
    "mid": {
        "anthropic": ("anthropic/claude-sonnet-5-5",),
        "openai": ("openai/gpt-6.2-sol-fast", "openai/gpt-6.1"),
        "google": ("google/gemini-4-neon",),
    },
    "fast": {
        "anthropic": ("anthropic/claude-haiku-5-5",),
        "openai": ("openai/gpt-6-luna",),
        "google": ("google/gemini-3.5-flash", "google/gemini-3.5-flash-lite"),
    },
}
STRONG = ("high", "xhigh", "max")
# The effort variants each provider takes, and how one it does not take is mapped (None: dropped, the model's default).
VARIANTS = {
    "anthropic": {"high": "high", "max": "max", "xhigh": "high", "medium": None, "low": None},
    "openai": {"low": "low", "medium": "medium", "high": "high", "xhigh": "xhigh", "max": "xhigh"},
    "google": {"low": "low", "medium": "medium", "high": "high", "xhigh": "xhigh", "max": "xhigh"},
}
FAMILY = (("claude", "anthropic"), ("gpt", "openai"), ("luna", "openai"), ("gemini", "google"))
_SPEC = re.compile(r"[A-Za-z0-9._-]+(?:/[A-Za-z0-9._:-]+)?(?:#[A-Za-z0-9._-]+)?")

# (reason, patterns): the first that matches names the failure. Bounded gaps keep a long log line from matching
# words that are far apart.
_FAILURES = (
    # "usage limit" alone is common in ordinary output (disk, memory): it needs an account or provider word, or a
    # person being told they reached it
    ("weekly_cap", (r"weekly\W+(?:\w+\W+){0,4}?(?:cap|limit)",
                    r"\b(?:token|api|weekly|monthly|daily|account|plan|provider|model)\W+(?:\w+\W+){0,2}?usage\W+limit",
                    r"\b(?:reached|hit|exceeded)\W+(?:\w+\W+){0,2}?usage\W+limit",
                    r"\busage\W+limit\W+(?:\w+\W+){0,4}?(?:week|month|day|plan|account)", r"\busage_limit",
                    r"tokens?\W+(?:\w+\W+){0,3}?cap\b", r"token_cap", r"request_refused")),
    # a bare status number or the word quota is common in test output: each needs the words a provider error carries
    ("rate_limit", (r"\b(?:http|status|error|code)\W{0,3}429\b", r"\b429\W+too\W+many\W+requests", r"\brate[\s_-]?limit(?!er)",
                    r"too many requests", r"(?:insufficient|exceeded|exhausted|reached)[\W_]+quota",
                    r"quota[\W_]+(?:exceeded|exhausted|reached|limit)")),
    # "model" as a word, not a file or module name (model.py, models/): "model.py not found" is a code failure
    ("unavailable", (r"\bmodel(?![./\w]).{0,80}?\b(?:not\W+found|unavailable|does\W+not\W+exist|is\W+not\W+supported)",
                     r"model_not_found", r"modelnotfound", r"overloaded", r"\b(?:http|status|error|code)\W{0,3}(?:50[23]|529)\b",
                     r"\b50[23]\W+service\W+unavailable", r"\b529\W+overloaded", r"service\W+unavailable")),
)
_SMALL = re.compile(r"(?:^|[-_])(?:nano|mini)(?:[-_]|$)")  # whole tokens only: "gemini" holds "mini"
_CANCELLED = re.compile(r"\b(?:cancel(?:l)?ed by (?:the )?user|keyboardinterrupt|interrupted by (?:the )?user)\b", re.I)
CANCEL_CODES = (130, -2)  # Ctrl-C: the person stopped it
PROVIDER_REASONS = ("weekly_cap", "rate_limit")  # the whole provider (the account) is out: skip its other models too


class Tier(NamedTuple):
    tier: str | None   # heavy, mid, fast, or None
    provider: str      # anthropic, openai, google or other
    model: str         # provider/model, without the variant
    variant: str | None


def split(spec: str) -> tuple[str, str | None]:
    """(provider/model, variant or None) of `provider/model[#variant]`."""
    model, _, variant = str(spec or "").strip().partition("#")
    return model, (variant.lower() or None)


def base(spec: str) -> str:
    """The model without its variant, lower case."""
    return split(spec)[0].lower()


ALIASES = {"luna": "gpt-6-luna", "haiku": "claude-haiku-5-5", "sonnet": "claude-sonnet-5-5", "opus": "claude-opus-5-5",
           "flash": "gemini-3.5-flash", "flash-lite": "gemini-3.5-flash-lite", "neon": "gemini-4-neon"}


def key(spec: str) -> str:
    """What two specs are the same model by: the name without provider or variant, short names resolved."""
    name = base(spec).rpartition("/")[2]
    return ALIASES.get(name, name)


def provider_of(spec: str) -> str:
    model = base(spec)
    prefix, slash, name = model.partition("/")
    if slash and prefix in PROVIDERS:
        return prefix
    name = name if slash else ALIASES.get(prefix, prefix)
    for word, provider in FAMILY:
        if name.startswith(word) or f"-{word}" in name:
            return provider
    return "other"


def _tier(name: str, variant: str | None) -> str | None:
    """The tier of a model name (no provider, no variant), lower case."""
    if name.startswith(("claude-opus", "claude-fable", "gpt-6.2-astra", "gemini-4-carbon")):
        return "heavy"
    if name.startswith("gpt-6.2-sol"):
        rest = name[len("gpt-6.2-sol"):]
        if variant in ("xhigh", "max") or rest == "":
            return "heavy"
        return "mid" if rest.endswith("fast") else None
    if name.startswith("gemini-4-neon"):
        return "heavy" if variant in STRONG else "mid"
    if name.startswith(("claude-sonnet", "gpt-6.1")):
        return "mid"
    if name.startswith(("claude-haiku", "gpt-6-luna", "luna")) or "flash" in name:
        return "fast"
    # newer generations of the same families
    if any(word in name for word in ("opus", "fable", "astra", "carbon")):
        return "heavy"
    if "sonnet" in name:
        return "mid"
    if any(word in name for word in ("haiku", "luna", "flash")) or _SMALL.search(name):
        return "fast"
    return None


def tier_of(model_spec: str) -> Tier:
    """The tier and provider of `provider/model[#variant]` (a bare model name is read by its family)."""
    model, variant = split(model_spec)
    lowered = model.lower()
    name = lowered.partition("/")[2] or lowered
    return Tier(_tier(name, variant), provider_of(model), model, variant)


def is_model_failure(error_text, exit_code=None) -> tuple[bool, str]:
    """(True, reason) when `error_text` says the model or its provider could not answer: `weekly_cap`, `rate_limit` or
    `unavailable`. (False, "") for anything else, and always for a person's cancellation (exit 130 or the words)."""
    if exit_code in CANCEL_CODES:
        return False, ""
    text = str(error_text or "")
    if not text.strip() or _CANCELLED.search(text):
        return False, ""
    for reason, patterns in _FAILURES:
        if any(re.search(pattern, text, re.IGNORECASE) for pattern in patterns):
            return True, reason
    return False, ""


def _carry(variant: str | None, target: str, tier: str) -> str:
    """`target` with the requested effort `variant` carried over when its provider takes it and it keeps the tier."""
    model, own = split(target)
    provider = provider_of(model)
    if own:  # the registry pins this variant to keep the model in its tier: only a stronger request raises it
        chosen = "xhigh" if variant in ("xhigh", "max") and own in STRONG else own
    elif variant is None:
        chosen = None
    else:
        chosen = VARIANTS.get(provider, {}).get(variant, variant if provider == "other" else None)
    if chosen and tier_of(f"{model}#{chosen}").tier != tier:
        chosen = own if own and tier_of(f"{model}#{own}").tier == tier else None
    return f"{model}#{chosen}" if chosen else model


def _excluded(exclude) -> tuple[set[str], set[str]]:
    providers, models = set(), set()
    for item in ([exclude] if isinstance(exclude, str) else exclude or ()):
        item = str(item).strip().lower()
        if not item:
            continue
        if "/" in item or item.partition("#")[0] not in PROVIDERS + ("other",):
            models.add(key(item))
        else:
            providers.add(item.partition("#")[0])
    return providers, models


def fallbacks_for(model_spec: str, *, exclude=(), available=None, bare_same_tier: bool = False) -> list[str]:
    """The same-tier alternatives to `model_spec`, best first: other providers before the model's own (taken in turn,
    so each other provider's first choice comes before any second choice), then the model's own provider's other
    models. `exclude` holds providers (`openai`) and models (`openai/gpt-6-luna`, any variant) already tried;
    `available`, when given, is the only models that may be proposed (compared without the variant). With
    `bare_same_tier` (for a caller that can pass only `--model provider/model`, no variant) every answer is a bare
    model, and only one that is in the tier without its variant: never `gemini-4-neon` for a heavy model. [] when the
    tier is unknown or nothing is left."""
    found = tier_of(model_spec)
    if found.tier is None:
        return []
    providers, models = _excluded(exclude)
    models.add(key(model_spec))
    allowed = None if available is None else {key(item) for item in available}
    table = REGISTRY[found.tier]
    others = [name for name in PROVIDERS if name != found.provider and name not in providers]
    lanes = [list(table.get(name, ())) for name in others]
    ordered = [lane[index] for index in range(max((len(lane) for lane in lanes), default=0))
               for lane in lanes if index < len(lane)]
    if found.provider not in providers:
        ordered += list(table.get(found.provider, ()))
    result, seen = [], set()
    for target in ordered:
        name = key(target)
        if name in models or name in seen or (allowed is not None and name not in allowed):
            continue
        if bare_same_tier:
            if tier_of(base(target)).tier != found.tier:
                continue
            seen.add(name)
            result.append(split(target)[0])
            continue
        seen.add(name)
        result.append(_carry(found.variant, target, found.tier))
    return result


def rebalance_seats(total_seats: int, models, *, failed_models=()) -> dict[str, int]:
    """{model: seats}: `total_seats` spread as evenly as possible over the models not in `failed_models` (compared
    by `key`: no provider, no variant), in their order; the first ones take the remainder. {} when every model failed, there are
    no models, or no seats."""
    failed = {key(item) for item in ([failed_models] if isinstance(failed_models, str) else failed_models or ())}
    healthy, seen = [], set()
    for model in ([models] if isinstance(models, str) else models or ()):
        name = key(model)
        if name and name not in failed and name not in seen:
            seen.add(name)
            healthy.append(model)
    try:
        total = int(total_seats)
    except (TypeError, ValueError):
        return {}
    if not healthy or total <= 0:
        return {}
    each, extra = divmod(total, len(healthy))
    return {model: each + (1 if index < extra else 0) for index, model in enumerate(healthy)}


def valid_spec(spec) -> bool:
    return isinstance(spec, str) and len(spec) <= 200 and _SPEC.fullmatch(spec) is not None
