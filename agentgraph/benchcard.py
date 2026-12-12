"""The scorecard of `agentgraph bench card LABEL_A LABEL_B [--html FILE] [--suite NAME]`: on the same fixed tasks, is
setup B better than setup A?

A label names `bench/results/<label>.jsonl` (rows of `bench run` and `bench suite`). `l-suite:METHOD` names the rows of
`l-suite.jsonl` made by one method (`direct`, `loop-1`, `loop-2`). Runs are paired by task; a task only one label has is
listed and left out of the verdicts. Verdicts say how B compares with A, by a fixed rule that is printed on the card:

- Every verdict uses the same exact two-sided sign test (p at most 0.10) over the tasks both labels have, and needs at
  least 5 of them, so a suite of fewer than 5 tasks never gives a verdict.
- Passing: a task goes to the setup that passed the larger share of its runs. Cost, time, turns, agent calls: a task goes
  to the setup with the lower value (the median over its runs). Ties go to neither. The median B/A is shown as the size.
- `same`: every task tied (passing), or every task's B/A within 5 percent of 1 (the other measures). Anything else is
  `too few runs to say`.
- A broken run (an error recorded, or no session found) counts as a failed run but is left out of cost, time, turns and
  agent calls; a task with no unbroken run in a setup is left out of those comparisons and listed.

The text and the page hold task ids, labels, numbers and the model name only, never a prompt, command, session id or path.
"""
from __future__ import annotations

import html
import random
import re
import statistics
from collections import Counter
from fractions import Fraction
from math import comb, isfinite, sqrt
from pathlib import Path

from . import bench

MIN_TASKS = 5
SAME_BAND = 0.05
MAX_P = 0.10
TOO_FEW = "too few runs to say"
INCONCLUSIVE = "inconclusive"
MIN_PAIRS = 10          # fewer paired runs than this never give better, worse or same
SAME_MARGIN = 0.10      # `same` for pass rates: the whole interval within plus or minus 10 points
Z95 = 1.959963984540054
BOOTSTRAP = 2000
BOOTSTRAP_SEED = 20260101
LSUITE = "l-suite"
FIRST_READ_GAP = 1000   # tokens: a larger gap between the setups' median first-turn cache reads is flagged
MEASURES = (("cost", "cost a run"), ("minutes", "time a run"), ("turns", "turns a run"), ("calls", "agent calls a run"))
RULE = (
    f"Every verdict compares B with A on the tasks both setups have, and needs at least {MIN_TASKS} of them. "
    f"A suite with fewer than {MIN_TASKS} tasks can never give a verdict.",
    "Passing: a task goes to the setup that passed the larger share of its runs. Cost, time, turns and agent calls: a task goes to "
    "B when B's value (the median of its runs) is lower, and to A when it is higher. Equal values go to neither.",
    f"Better or worse: one setup wins more tasks, and an exact two-sided sign test gives a p value of at most {MAX_P:.2f} "
    f"(the chance of a split that lopsided if the setups were really equal). For example, 5 of 5 tasks gives a verdict, "
    f"4 of 5 does not. The median of B divided by A is shown as the size of the difference.",
    f"Same: for the other measures, every task's B divided by A is within {SAME_BAND:.0%} of 1. For passing, every task tied and the "
    f"paired interval (below) inside plus or minus {SAME_MARGIN:.0%}; a tied sample too small for that is \"{INCONCLUSIVE}\", not same.",
    f"Anything else is \"{TOO_FEW}\".",
    f"Paired pass rate: runs are paired by task and rep only when the key is unique on both sides. "
    f"B minus A is shown with a 95% interval (Newcombe's paired Wilson-score "
    f"interval), the discordant pairs (only B passed, only A passed) and an exact sign test on them. Better or worse needs at least "
    f"{MIN_PAIRS} pairs and an interval that excludes zero; the same needs the interval inside plus or minus {SAME_MARGIN:.0%}; "
    f"otherwise \"{INCONCLUSIVE}\". Reps of one task are not independent, so the interval is optimistic when the reps agree.",
    "Visible and hidden: a row of a scenario whose check is a unittest run records which of the failing tests (names only) came from "
    "the visible tests and which from the hidden ones, so a quick fix that passes what the agent could see shows as hidden failures. "
    "The visible and hidden pass rates count only runs where that is known; the paired hidden pass rate uses the same method as the "
    "paired pass rate, on the pairs where both runs know it. A check that is not a unittest run, or a row from before the split, is unknown.",
    "Cost per solved task: the cost of a setup's unbroken paired runs (failed runs included) divided by the runs that passed, with a "
    "95% bootstrap interval that resamples whole tasks. Missing or incomplete prices prevent a cost per solve.",
    "Cache state: cost and token numbers are only fair when both setups started from the same cache state. Rows record it "
    "(cold: a nonce per run, uncontrolled: left alone) with the root's first-turn cache read; a card whose setups differ, or whose "
    "first-turn cache reads differ by more than 1,000 tokens, says so in its warnings.",
    "A broken run (an error was recorded, or its session was not found) counts as a failed run, but is left out of cost, time, "
    "turns and agent calls. A task with no unbroken run in a setup is left out of those comparisons and listed.",
)


# ---- reading the runs ----

def _number(value):
    return value if type(value) in (int, float) and isfinite(value) else None


def _cost(row: dict):
    """A flagged cost is only a subtotal, even when it is zero."""
    cost = _number(row.get("cost"))
    return cost if not row.get("cost_incomplete") and cost is not None and cost >= 0 else None


def cost_below_bill(row: dict) -> bool:
    """Older producers rounded both totals to six decimals, without a completeness flag."""
    cost, billed = _number(row.get("cost")), _number(row.get("cost_sessions"))
    return cost is not None and billed is not None and billed > cost + 1e-6


def observed_models(row: dict) -> tuple[set[str], set[str]]:
    """Models seen on turns and those outside the pin. Turn IDs do not include the variant."""
    listed = row.get("models_used")
    used = {m for m in listed if isinstance(m, str)} if isinstance(listed, list) else set()
    off = used - {str(row["model"]).partition("#")[0]} if row.get("model") else set()
    return used, off


def _broken(row: dict) -> bool:
    """A crashed run or one whose session was not found: its cost, time and counts are zeros, not real numbers. Rows from
    older files without these keys are not broken."""
    return bool(row.get("error")) or _number(row.get("sessions")) == 0


def _rep(row: dict):
    rep = row.get("rep")
    return rep if isinstance(rep, int) and not isinstance(rep, bool) else None


def _scenario_run(row: dict):
    check = row.get("check")
    passed = check.get("passed") if isinstance(check, dict) else None
    if row.get("probe_agent") or not isinstance(passed, bool) or not isinstance(row.get("scenario"), str):
        return None
    read = bench._usage(row.get("first_turn_cache_read"))
    visible, hidden = row.get("visible_passed"), row.get("hidden_passed")   # rows from before the split have neither
    return {"task": row["scenario"], "rep": _rep(row), "passed": passed and not _broken(row),
            "visible": visible if isinstance(visible, bool) else None, "hidden": hidden if isinstance(hidden, bool) else None, "broken": _broken(row), "cost": _cost(row), "seconds": _number(row.get("wall_seconds")),
            "turns": None if row.get("tokens_incomplete") else _number(row.get("turns")),
            "calls": bench._value(row, "calls"),
            "cache_start": row["cache_start"] if isinstance(row.get("cache_start"), str) else None,
            "first_read": read if read is not None and int(read) == read else None}


def _lsuite_run(row: dict):
    """A run of the l-suite passes when its visible and its hidden check both did; `calls` there are model steps (turns)."""
    if row.get("fake") or not isinstance(row.get("task"), str) or not isinstance(row.get("visible"), bool) or not isinstance(row.get("hidden"), bool):
        return None
    roots, sessions = row.get("roots"), _number(row.get("sessions"))
    # As in the l-suite runner, a higher loop bill is a floor, not a replacement for an incomplete total.
    cost, floor = _cost(row), bench._usage(row.get("loop_cost"))
    if cost is not None and floor is not None and floor > cost:
        cost = None if bench._exceeds_bill(floor, cost) else floor
    return {"task": row["task"], "rep": _rep(row), "passed": row["visible"] and row["hidden"], "visible": row["visible"], "hidden": row["hidden"], "broken": _broken(row), "cost": cost,
            "seconds": _number(row.get("seconds")), "turns": _number(row.get("calls")),
            "calls": max(0, sessions - len(roots)) if sessions is not None and isinstance(roots, list) else None,
            "cache_start": None, "first_read": None}


def load_runs(spec: str, results: Path | None = None, suite: str | None = None) -> dict:
    """{label, runs, hashes, models, models_used, models_off, notes} for a label or `l-suite:METHOD`. A label with no file or no rows gives no runs
    and a note."""
    name, colon, method = spec.partition(":")
    lsuite = bool(colon) and name == LSUITE
    if colon and not lsuite:
        raise bench.BenchError(f"{spec!r}: only {LSUITE}:METHOD takes a method")
    if lsuite and not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", method):
        raise bench.BenchError(f"{spec!r}: the method must be a plain name")
    notes, rows = [], []
    folder = Path(results) if results is not None else bench.RESULTS
    if (folder / f"{bench._label(name)}.jsonl").is_file():
        rows = bench.read_rows(name, results, warnings=notes)
    else:
        notes.append(f"{spec}: no results file")
    if lsuite:
        rows = [r for r in rows if r.get("method") == method]
    if suite is not None:
        rows = [r for r in rows if r.get("suite") == suite]
    pairs = [(row, (_lsuite_run if lsuite else _scenario_run)(row)) for row in rows]
    skipped = sum(1 for _, run in pairs if run is None)
    pairs = [(row, run) for row, run in pairs if run is not None]
    if skipped and pairs:
        notes.append(f"{spec}: {skipped} rows without a pass or fail result were left out")
    if not pairs and not notes:
        notes.append(f"{spec}: no rows with a pass or fail result")
    if any(run["cost"] is not None and cost_below_bill(row) for row, run in pairs):
        notes.append(f"{spec}: recorded cost is below the session bill; costs are descriptive only")
    hashes = sorted({str(row["config_hash"]) for row, _ in pairs if row.get("config_hash")})
    if len(hashes) > 1:
        notes.append(f"{spec}: rows from {len(hashes)} different configs ({', '.join(hashes)}); they are not one setup")
    models = sorted({str(row["model"]) for row, _ in pairs if row.get("model")})
    used, off = set(), set()
    for row, _ in pairs:
        listed, off_pin = observed_models(row)
        used.update(listed)
        off.update(off_pin)
    runs = [run for _, run in pairs]
    for run in runs:
        run["minutes"] = run["seconds"] / 60 if run["seconds"] is not None else None
    traceable = all(not row.get("fake") and row.get("config_hash") and row.get("model")
                    and isinstance(row.get("models_used"), list) and row["models_used"]
                    and isinstance(row.get("sessions"), int) and row["sessions"] > 0 for row, _ in pairs)
    revisions = {}
    for row, run in pairs:
        rev = row.get("check_rev")
        if not isinstance(rev, str) or not rev or revisions.setdefault(run["task"], rev) != rev:
            traceable = False
    return {"label": spec, "runs": runs, "hashes": hashes, "models": models, "models_used": sorted(used),
            "traceable": traceable, "revisions": revisions,
            "models_off": sorted(off), "notes": notes}


# ---- the numbers ----

def _median(values):
    return statistics.median(values) if values and None not in values else None


def _by_task(runs: list[dict]) -> dict:
    tasks: dict = {}
    for run in runs:
        tasks.setdefault(run["task"], []).append(run)
    return tasks


def _clean(runs: list[dict]) -> list[dict]:
    return [r for r in runs if not r["broken"]]


def _task_row(runs: list[dict] | None) -> dict | None:
    """Passing counts every run; the measures use the unbroken runs only (None when there is none)."""
    if not runs:
        return None
    clean = _clean(runs)
    return {"runs": len(runs), "passed": sum(1 for r in runs if r["passed"]), "broken": len(runs) - len(clean),
            **{key: _median([r[key] for r in clean]) for key, _ in MEASURES}}


def _summary(data: dict) -> dict:
    runs = data["runs"]
    tasks = _by_task(runs)
    clean = _clean(runs)
    known = {side: [r[side] for r in runs if r.get(side) is not None] for side in ("visible", "hidden")}   # runs whose result is known
    return {"label": data["label"], "runs": len(runs), "passed": sum(1 for r in runs if r["passed"]), "tasks": len(tasks),
            "broken": len(runs) - len(clean),
            **{f"{side}_passed": sum(values) for side, values in known.items()}, **{f"{side}_runs": len(values) for side, values in known.items()},
            "tasks_all_passed": sum(1 for t in tasks.values() if all(r["passed"] for r in t)),
            **{key: _median([r[key] for r in clean]) for key, _ in MEASURES}}


def sign_test_p(wins_a: int, wins_b: int) -> float:
    """Two-sided exact p value of a split of `wins_a` and `wins_b` between two setups that win equally often."""
    n = wins_a + wins_b
    if n == 0:
        return 1.0
    tail = sum(comb(n, i) for i in range(min(wins_a, wins_b) + 1)) / 2 ** n
    return min(1.0, 2 * tail)


def _ratio(a, b):
    """B divided by A; 1.0 when both are zero, infinity when only A is zero."""
    if a == 0:
        return 1.0 if b == 0 else float("inf")
    return b / a


def _tasks(n: int) -> str:
    return f"{n} task" + ("" if n == 1 else "s")


def _runs(n: int) -> str:
    return f"{n} run" + ("" if n == 1 else "s")


def _decide(tasks: int, b_wins: int, a_wins: int, same: bool) -> str:
    """The one rule for every measure: at least MIN_TASKS tasks; `same` first; else the sign test must reach MAX_P."""
    if tasks < MIN_TASKS:
        return TOO_FEW
    if same:
        return "same"
    if sign_test_p(a_wins, b_wins) <= MAX_P:
        return "better" if b_wins > a_wins else "worse"
    return TOO_FEW


def passing_verdict(pairs: list[tuple[dict, dict]], paired: dict | None = None) -> dict:
    """pairs: (task row of A, task row of B). A sample where every task tied is `same` only when the paired interval
    (`paired`, from `paired_difference`) supports it; otherwise it is `inconclusive`."""
    a_more = sum(1 for a, b in pairs if Fraction(a["passed"], a["runs"]) > Fraction(b["passed"], b["runs"]))
    b_more = sum(1 for a, b in pairs if Fraction(a["passed"], a["runs"]) < Fraction(b["passed"], b["runs"]))
    tied = len(pairs) - a_more - b_more
    p = sign_test_p(a_more, b_more)
    detail = f"B passed a larger share on {_tasks(b_more)}, A on {_tasks(a_more)}, {tied} tied" + (f"; p = {p:.3f}" if a_more + b_more else "")
    verdict = _decide(len(pairs), b_more, a_more, a_more + b_more == 0)
    if verdict == "same" and not (paired and paired["verdict"] == "same"):
        verdict = INCONCLUSIVE
        detail += "; too few runs to show they are equal (see the paired pass rate)"
    return {"measure": "passing", "name": "passing", "verdict": verdict, "detail": detail, "tasks": len(pairs)}


def measure_verdict(key: str, name: str, pairs: list[tuple[dict, dict]]) -> dict:
    """pairs: (task row of A, task row of B); a task with no number on one side is left out of this measure."""
    both = [(a[key], b[key]) for a, b in pairs if a[key] is not None and b[key] is not None]
    if not both:
        return {"measure": key, "name": name, "verdict": TOO_FEW, "detail": "no task has this number on both sides", "tasks": 0}
    ratios = [_ratio(a, b) for a, b in both]
    lower, higher = sum(1 for a, b in both if b < a), sum(1 for a, b in both if b > a)
    equal = len(both) - lower - higher
    median = statistics.median(ratios)
    shown = "no ratio (A is zero)" if median == float("inf") else f"median B/A {median:.2f}"
    detail = f"{shown}; B lower on {_tasks(lower)}, higher on {_tasks(higher)}, equal on {equal}" + (
        f"; p = {sign_test_p(higher, lower):.3f}" if lower + higher else "")
    same = all(abs(r - 1) <= SAME_BAND + 1e-9 for r in ratios)      # the slack is for float rounding at exactly 5%
    return {"measure": key, "name": name, "verdict": _decide(len(both), lower, higher, same), "detail": detail, "tasks": len(both)}


# ---- paired pass rate and cost per solved task ----

def wilson(k: int, n: int, z: float = Z95) -> tuple[float, float]:
    """The Wilson score interval for k successes in n trials ((0, 1) when n is 0)."""
    if n == 0:
        return 0.0, 1.0
    p, z2 = k / n, z * z
    centre = (p + z2 / (2 * n)) / (1 + z2 / n)
    half = z * sqrt(p * (1 - p) / n + z2 / (4 * n * n)) / (1 + z2 / n)
    return max(0.0, centre - half), min(1.0, centre + half)


def newcombe_paired(both: int, b_only: int, a_only: int, neither: int, z: float = Z95) -> tuple[float, float, float]:
    """(difference, low, high) of the B pass rate minus the A pass rate from paired counts: Newcombe's method 10 (Wilson
    score intervals joined with a continuity-corrected estimate of the correlation between the pairs)."""
    n = both + b_only + a_only + neither
    if n == 0:
        return 0.0, -1.0, 1.0
    p_b, p_a = (both + b_only) / n, (both + a_only) / n
    l_b, u_b = wilson(both + b_only, n, z)
    l_a, u_a = wilson(both + a_only, n, z)
    margins = (both + b_only) * (a_only + neither) * (both + a_only) * (b_only + neither)
    phi = 0.0
    if margins:
        # Newcombe (1998), Statistics in Medicine 17:2635-2650, method 10: phi = C / sqrt(A), A the product of the four margins.
        # The continuity correction applies to the numerator ad - bc only when it is positive: it is shrunk by n/2 and floored
        # at 0; zero or negative values are used as they are. Sources: the R code in StatsDirect's help for paired proportions
        # ("Newcombe's continuity correction of the numerator of phi when it is positive") and statsmodels'
        # confint_proportions_paired(method="newcomb"), which agrees with R's ratesci and PropCIs.
        c = both * neither - b_only * a_only
        c = max(c - n / 2, 0) if c > 0 else c
        phi = c / sqrt(margins)
    low = (p_b - l_b, u_a - p_a)
    high = (u_b - p_b, p_a - l_a)
    diff = p_b - p_a
    return (diff,
            diff - sqrt(max(0.0, low[0] ** 2 - 2 * phi * low[0] * low[1] + low[1] ** 2)),
            diff + sqrt(max(0.0, high[0] ** 2 - 2 * phi * high[0] * high[1] + high[1] ** 2)))


def pair_runs(tasks_a: dict, tasks_b: dict, tasks: list[str], *, strict: bool = False) -> tuple[list[tuple[str, dict, dict]], int]:
    """(task, run of A, run of B) for every task and rep both setups have, and the number of runs left unpaired. Reps that
    are unique numbers on both sides pair by number. Only legacy callers may fall back to position; cards use strict mode."""
    pairs, left = [], 0
    for task in tasks:
        runs_a, runs_b = tasks_a[task], tasks_b[task]
        counts = [Counter(map(_rep, runs)) for runs in (runs_a, runs_b)]
        if not strict and any(None in c or max(c.values(), default=0) > 1 for c in counts):
            matched = list(zip(runs_a, runs_b))
        else:
            unique = {rep for rep, n in counts[0].items() if rep is not None and n == counts[1][rep] == 1}
            by_b = {_rep(r): r for r in runs_b if _rep(r) in unique}
            matched = [(r, by_b[_rep(r)]) for r in runs_a if _rep(r) in unique]
        pairs += [(task, x, y) for x, y in matched]
        left += len(runs_a) + len(runs_b) - 2 * len(matched)
    return pairs, left


def _signed(value: float) -> str:
    return f"{value * 100:+.1f}"


def paired_difference(pairs: list[tuple[str, dict, dict]], unpaired: int = 0) -> dict:
    """The paired pass-rate view of B against A (see the module docstring)."""
    both = sum(1 for _, a, b in pairs if a["passed"] and b["passed"])
    b_only = sum(1 for _, a, b in pairs if b["passed"] and not a["passed"])
    a_only = sum(1 for _, a, b in pairs if a["passed"] and not b["passed"])
    neither = len(pairs) - both - b_only - a_only
    n = len(pairs)
    diff, low, high = newcombe_paired(both, b_only, a_only, neither)
    p = sign_test_p(a_only, b_only)
    if n < MIN_PAIRS:
        verdict, why = INCONCLUSIVE, f"only {n} paired runs, at least {MIN_PAIRS} are needed"
    elif low > 0:
        verdict, why = "better", "the interval is above zero"
    elif high < 0:
        verdict, why = "worse", "the interval is below zero"
    elif -SAME_MARGIN <= low and high <= SAME_MARGIN:
        verdict, why = "same", f"the interval is within {SAME_MARGIN * 100:.0f} points of zero"
    else:
        verdict, why = INCONCLUSIVE, "the interval crosses zero"
    detail = (f"B minus A {_signed(diff)} points (95% interval {_signed(low)} to {_signed(high)}, Newcombe paired Wilson) over {n} paired runs; "
              f"only B passed {b_only}, only A passed {a_only}, both {both}, neither {neither}; exact sign test p = {p:.3f}; {why}")
    return {"measure": "paired", "name": "paired pass rate", "verdict": verdict, "detail": detail, "tasks": n, "pairs": n,
            "difference": diff, "low": low, "high": high, "method": "Newcombe paired Wilson score, 95%",
            "discordant": {"b_only": b_only, "a_only": a_only}, "both_passed": both, "both_failed": neither, "sign_test_p": p,
            "unpaired_runs": unpaired}


def hidden_paired(pairs: list[tuple[str, dict, dict]], unpaired: int = 0) -> dict | None:
    """The paired view on the hidden tests alone: pairs where both runs have a known hidden result. None when there is none."""
    known = [(t, {**x, "passed": x["hidden"]}, {**y, "passed": y["hidden"]}) for t, x, y in pairs if x.get("hidden") is not None and y.get("hidden") is not None]
    if not known:
        return None
    got = paired_difference(known, unpaired)
    got.update(measure="hidden_paired", name="paired hidden pass rate")
    return got


def _cost_sums(runs: list[dict]) -> tuple[float, int]:
    """(cost, passed) over the unbroken runs that have a cost."""
    used = [r for r in runs if not r["broken"] and r["cost"] is not None]
    return sum(r["cost"] for r in used), sum(1 for r in used if r["passed"])


def _percentile(sorted_values: list[float], q: float) -> float:
    position = q * (len(sorted_values) - 1)
    lower = int(position)
    upper = min(lower + 1, len(sorted_values) - 1)
    return sorted_values[lower] + (sorted_values[upper] - sorted_values[lower]) * (position - lower)


def cost_per_solved(pairs: list[tuple[str, dict, dict]], resamples: int = BOOTSTRAP, seed: int = BOOTSTRAP_SEED) -> dict:
    """Cost per solved task for each setup over the paired runs, with percentile bootstrap intervals (tasks resampled with
    their reps), and the interval of B minus A from the same resamples. An interval is None when too few resamples had a
    solved task on the side(s) concerned."""
    by_task: dict = {}
    missing = [False, False]
    for task, a, b in pairs:
        groups = by_task.setdefault(task, ([], []))
        for side, run in enumerate((a, b)):
            groups[side].append(run)
            # A missing price (including a failure's) invalidates the estimate, not just that bootstrap draw.
            if not run["broken"] and run["cost"] is None:
                missing[side] = True
    sums = [(_cost_sums(a), _cost_sums(b)) for a, b in by_task.values()]

    def totals(chosen):
        return [(sum(s[side][0] for s in chosen), sum(s[side][1] for s in chosen)) for side in (0, 1)]

    def ratio(total, side):
        return total[0] / total[1] if total[1] and not missing[side] else None

    point = totals(sums)
    out = {"unit": "task", "resamples": 0, "tasks": len(sums)}
    for side, label in enumerate(("a", "b")):
        out[label] = {"cost": point[side][0], "solved": point[side][1], "per_solved": ratio(point[side], side), "interval": None}
        if missing[side]:
            out[label]["incomplete"] = True
    out["difference"] = {"value": None if None in (out["a"]["per_solved"], out["b"]["per_solved"]) else out["b"]["per_solved"] - out["a"]["per_solved"],
                         "interval": None}
    if len(sums) < 2:
        return out
    rng = random.Random(seed)
    draws = ([], [], [])
    for _ in range(resamples):
        total = totals([sums[rng.randrange(len(sums))] for _ in sums])
        ra, rb = ratio(total[0], 0), ratio(total[1], 1)
        if ra is not None:
            draws[0].append(ra)
        if rb is not None:
            draws[1].append(rb)
        if ra is not None and rb is not None:
            draws[2].append(rb - ra)
    out["resamples"] = resamples
    for key, draw in zip(("a", "b", "difference"), draws):
        if len(draw) >= 0.9 * resamples:
            draw.sort()
            interval = [_percentile(draw, 0.025), _percentile(draw, 0.975)]
            (out["difference"] if key == "difference" else out[key])["interval"] = interval
    return out


def _states(data: dict) -> list[str]:
    return sorted({r.get("cache_start") or "unknown" for r in data["runs"]})


def cache_state(a: dict, b: dict) -> dict:
    """The cache state each label's runs started from, and what to warn about. Cost and token numbers are only fair when both
    sides started alike: rows of one label in several states, or two labels in different ones, are flagged (rows with no state, from
    before it was recorded, on both sides are left alone). The median first-turn cache read of the root session is the realised
    state: sides that both say cold but read very different amounts from the cache are flagged too."""
    states_a, states_b = _states(a), _states(b)
    out = {"a": states_a, "b": states_b, "mixed": False, "warnings": []}
    for side, states in ((a, states_a), (b, states_b)):
        if len(states) > 1:
            out["mixed"] = True
            out["warnings"].append(f"{side['label']}'s rows started from different cache states ({', '.join(states)}); "
                                   f"cost and token numbers over them are not comparable")
    if states_a != states_b and not out["mixed"]:
        out["mixed"] = True
        out["warnings"].append(f"the two setups started from different cache states (A {', '.join(states_a)}; B {', '.join(states_b)}); "
                               f"their cost and token numbers are not comparable (a setup that starts warm is paid less for the same work)")
    elif states_a != states_b:
        out["warnings"].append(f"the two setups started from different cache states (A {', '.join(states_a)}; B {', '.join(states_b)})")
    if not out["mixed"] and states_a == states_b == ["uncontrolled"]:
        out["warnings"].append("the cache state was not controlled (--cache-start none): a setup whose prompt prefix is shared by every "
                               "session reads it from the cache and pays less than one whose prefix is new each time")
    reads = [_median([r.get("first_read") for r in side["runs"]]) for side in (a, b)]
    out["first_read_a"], out["first_read_b"] = reads
    if None not in reads and abs(reads[0] - reads[1]) > FIRST_READ_GAP:
        out["warnings"].append(f"the first-turn cache read differs between the setups (median {reads[0]:,.0f} tokens in A, {reads[1]:,.0f} in B): "
                               f"they did not start from the same cache state in practice")
    return out


def _value(a, b, matched, paired, hidden, solved, warnings, suite):
    """A conservative claim about this sample, not a universal product ranking.

    Repetitions can tighten estimates but cannot manufacture independent tasks.
    Require agreement of the task-level and paired results on both checks.
    """
    keys_a, keys_b = ({(r["task"], r["rep"]) for r in side["runs"]} for side in (a, b))
    rows = [r for side in (a, b) for r in side["runs"]]
    if (not suite or warnings or not matched or keys_a != keys_b or len(keys_a) != len(matched)
            or any(len(side["runs"]) != len(matched) for side in (a, b))
            or a.get("revisions") != b.get("revisions")
            or any(not side.get("traceable") or len(side["models"]) != 1 for side in (a, b))
            or any(r["rep"] is None or r["cache_start"] != "cold" or r["first_read"] != 0
                   or r["cost"] is None or not isfinite(r["cost"]) or r["cost"] < 0
                   or r["hidden"] is None or r["visible"] is None for r in rows)):
        return {"status": "uncontrolled", "detail": "No value claim. Require one named suite, a shared pinned model, "
                "complete unique task/rep pairs, matching check revisions, clean cold starts, costs and visible and hidden checks."}

    def wins(field):
        margins = {}
        for task, x, y in matched:
            margins[task] = margins.get(task, 0) + int(y[field]) - int(x[field])
        better = sum(v > 0 for v in margins.values())
        worse = sum(v < 0 for v in margins.values())
        return better > worse and sign_test_p(better, worse) <= .05

    diff = solved["difference"]
    if diff["value"] is None:
        cost = "cost per solve unavailable"
    elif not diff["value"]:
        cost = "equal observed cost per solve"
    else:
        cost = f"B cost ${abs(diff['value']):.4f} {'more' if diff['value'] > 0 else 'less'} per solve"
    if (paired["verdict"] == hidden["verdict"] == "better" and wins("passed") and wins("hidden")):
        if diff["interval"] and diff["interval"][1] < 0:
            return {"status": "supported", "detail": f"On these tasks B improved overall and hidden pass rates; {cost}."}
        return {"status": "trade-off", "detail": f"B improved overall and hidden pass rates but savings are not established; {cost}."}
    why = "both passed every check" if all(r["passed"] and r["hidden"] and r["visible"] for r in rows) else "no reliable joint pass-rate gain"
    return {"status": "not shown", "detail": f"No joint quality and cost advantage shown: {why}; {cost}."}


def build_card(a: dict, b: dict, suite: str | None = None) -> dict:
    """The whole card as plain data, from two `load_runs` results."""
    tasks_a, tasks_b = _by_task(a["runs"]), _by_task(b["runs"])
    both = sorted(set(tasks_a) & set(tasks_b))
    pairs = [(_task_row(tasks_a[t]), _task_row(tasks_b[t])) for t in both]
    matched, unpaired = pair_runs(tasks_a, tasks_b, both, strict=True)
    paired = paired_difference(matched, unpaired)
    hidden = hidden_paired(matched, unpaired)
    verdicts = [passing_verdict(pairs, paired)] + [measure_verdict(key, name, pairs) for key, name in MEASURES] + [
        {k: paired[k] for k in ("measure", "name", "verdict", "detail", "tasks")}]
    warnings = list(a["notes"]) + list(b["notes"])
    only_a, only_b = sorted(set(tasks_a) - set(tasks_b)), sorted(set(tasks_b) - set(tasks_a))
    if only_a:
        warnings.append(f"tasks only in {a['label']}, left out of the verdicts: {', '.join(only_a)}")
    if only_b:
        warnings.append(f"tasks only in {b['label']}, left out of the verdicts: {', '.join(only_b)}")
    if a["models"] and b["models"] and a["models"] != b["models"]:
        warnings.append("the two setups did not use the same model")
    if a["models_used"] and b["models_used"] and a["models_used"] != b["models_used"]:
        warnings.append(f"the two setups ran different models: {a['label']} used {', '.join(a['models_used'])}; "
                        f"{b['label']} used {', '.join(b['models_used'])}")
    for side in (a, b):
        if side["models_off"]:
            warnings.append(f"{side['label']} used a model other than its pinned model: {', '.join(side['models_off'])}")
        if any(not r["broken"] and r["cost"] is None for r in side["runs"]):
            warnings.append(f"{side['label']}: missing or incomplete cost; affected medians are unavailable")
        if suite and any(r["cache_start"] != "cold" or r["first_read"] != 0 for r in side["runs"]):
            warnings.append(f"{side['label']}: value requires cold starts and an explicit zero first-turn cache read for every run")
    summary_a, summary_b = _summary(a), _summary(b)
    for summary in (summary_a, summary_b):
        if summary["broken"]:
            warnings.append(f"{summary['label']}: {_runs(summary['broken'])} broken (an error, or no session found); they count as "
                            f"failed runs but are left out of cost, time, turns and agent calls")
    no_clean = {}
    for side, tasks in (("a", tasks_a), ("b", tasks_b)):
        no_clean[side] = [t for t in both if not _clean(tasks[t])]
        if no_clean[side]:
            warnings.append(f"tasks with no unbroken run in {(a if side == 'a' else b)['label']}, left out of the cost, time, turns "
                            f"and agent call comparisons: {', '.join(no_clean[side])}")
    cache = cache_state(a, b)
    warnings += cache.pop("warnings")
    if unpaired:
        warnings.append(f"{_runs(unpaired)} had no partner (missing, duplicate or unmatched task/rep) and are left out of the paired view")
    solved = cost_per_solved(matched)
    return {"a": summary_a, "b": summary_b, "paired": paired, "hidden_paired": hidden, "cost_per_solved": solved,
            "value": _value(a, b, matched, paired, hidden, solved, warnings, suite),
            "compared": both, "no_clean": no_clean, "only_a": only_a, "only_b": only_b, "verdicts": verdicts,
            "table": [{"task": t, "a": _task_row(tasks_a.get(t)), "b": _task_row(tasks_b.get(t)), "compared": t in both}
                      for t in sorted(set(tasks_a) | set(tasks_b))],
            "warnings": warnings, "suite": suite, "models": sorted(set(a["models"]) | set(b["models"])), "cache": cache}


# ---- text ----

def _money(value) -> str:
    return "-" if value is None else (f"${value:.4f}" if value < 1 else f"${value:.2f}")


def _plain(value) -> str:
    return "-" if value is None else f"{value:.1f}".rstrip("0").rstrip(".")


def _minutes(value) -> str:
    return "-" if value is None else f"{value:.1f}"


def _cells(summary: dict) -> list[str]:
    return [f"{summary['passed']} of {summary['runs']}", f"{summary['tasks_all_passed']} of {summary['tasks']}", _money(summary["cost"]),
            _minutes(summary["minutes"]), _plain(summary["turns"]), _plain(summary["calls"])]


def cost_per_solved_lines(card: dict) -> list[str]:
    """One line a setup: the cost per solved task with its bootstrap interval, and one for B minus A."""
    data = card["cost_per_solved"]

    def money(value):
        return "-" if value is None else f"${value:.4f}"

    def span(interval):
        return "no interval" if not interval else f"95% bootstrap interval {money(interval[0])} to {money(interval[1])}"

    lines = []
    for side, name in (("a", "A"), ("b", "B")):
        item = data[side]
        if item.get("incomplete"):
            lines.append(f"{name} ({card[side]['label']}): cost per solved task unavailable (incomplete costs)")
            continue
        lines.append(f"{name} ({card[side]['label']}): {money(item['per_solved'])} per solved task ({money(item['cost'])} over {_runs(item['solved'])} solved); {span(item['interval'])}")
    diff = data["difference"]
    if diff["value"] is not None:
        lines.append(f"B minus A: {diff['value']:+.4f} dollars per solved task; {span(diff['interval'])}")
    return lines


def render_text(card: dict) -> str:
    a, b = card["a"], card["b"]
    lines = [f"bench card: {a['label']} (A) against {b['label']} (B)" + (f", suite {card['suite']}" if card["suite"] else "")]
    if card["models"]:
        lines.append("model: " + ", ".join(card["models"]))
    lines += [f"warning: {w}" for w in card["warnings"]]
    lines.append(f"Value ({card['value']['status']}): {card['value']['detail']}")
    lines.append("")
    width = max(14, len(a["label"]) + 2, len(b["label"]) + 2)
    lines.append(f"{'':<24}{a['label']:>{width}}{b['label']:>{width}}")
    names = ("runs passed", "tasks all passed", "cost a run (median)", "minutes a run (median)", "turns (median)", "agent calls (median)")
    for name, x, y in zip(names, _cells(a), _cells(b)):
        lines.append(f"{name:<24}{x:>{width}}{y:>{width}}")
    for side, name in (("visible", "visible tests passed"), ("hidden", "hidden tests passed")):
        if a[f"{side}_runs"] or b[f"{side}_runs"]:
            cells = [f"{x[f'{side}_passed']} of {x[f'{side}_runs']}" if x[f"{side}_runs"] else "-" for x in (a, b)]
            lines.append(f"{name:<24}{cells[0]:>{width}}{cells[1]:>{width}}")
    if a["broken"] or b["broken"]:
        lines.append(f"{'broken runs':<24}{a['broken'] or '-':>{width}}{b['broken'] or '-':>{width}}")
    lines += ["", f"B compared with A, on {_tasks(len(card['compared']))} both have:"]
    lines += [f"  {v['name']:<18}{v['verdict']:<22}{v['detail']}" for v in card["verdicts"]]
    if card.get("hidden_paired"):
        h = card["hidden_paired"]
        lines.append(f"  {h['name']}  {h['verdict']:<22}{h['detail']}")
    lines += ["", f"Cost per solved task, over the {_tasks(card['cost_per_solved']['tasks'])} with paired runs (failed runs' cost included):"]
    lines += [f"  {text}" for text in cost_per_solved_lines(card)]
    lines += ["", "How to read this:"] + [f"  {text}" for text in RULE]
    return "\n".join(lines) + "\n"


# ---- the page ----

CSS = """
html { background: #121111; }
body { margin: 0 auto; max-width: 980px; padding: 56px 32px 80px; background: #121111; color: #e9ddd3;
       font: 16px/1.6 -apple-system, "Helvetica Neue", Helvetica, Arial, sans-serif; }
h1 { font-size: 30px; font-weight: 500; margin: 0 0 8px; }
h2 { font-size: 20px; font-weight: 500; margin: 64px 0 20px; color: #f0b79a; }
.small, td.small, th { font-size: 13px; }
.muted, .neutral { color: #8f8a85; }
.accent, .better { color: #f0b79a; }
.worse { color: #e8705f; }
.setups { display: grid; grid-template-columns: 1fr 1fr; gap: 48px; margin-top: 40px; }
.setup h3 { font-size: 16px; font-weight: 500; margin: 0 0 16px; }
.numbers { display: flex; gap: 32px; }
.setup > .small.worse { margin-top: 14px; }
.number .big { font-size: 40px; line-height: 1.1; font-weight: 300; color: #f0b79a; }
.number .small { display: block; margin-top: 8px; color: #8f8a85; }
ul.verdicts { list-style: none; padding: 0; margin: 0; }
ul.verdicts li { padding: 12px 0; border-bottom: 1px solid #2a2726; }
ul.verdicts .word { display: inline-block; min-width: 230px; }
table { border-collapse: collapse; width: 100%; margin-top: 8px; }
th, td { text-align: left; padding: 14px 12px 14px 0; border-bottom: 1px solid #2a2726; font-weight: 400; vertical-align: middle; }
th { color: #8f8a85; }
.dot { display: inline-block; width: 11px; height: 11px; border-radius: 50%; margin-right: 5px; box-sizing: border-box; }
.dot.on { background: #f0b79a; border: 1.5px solid #f0b79a; }
.dot.off { background: transparent; border: 1.5px solid #e8705f; }
.dots .count { margin-left: 6px; color: #8f8a85; font-size: 13px; }
.how p { margin: 0 0 14px; }
.how ul { margin: 0; padding-left: 20px; }
@media (max-width: 720px) { .setups { grid-template-columns: 1fr; } .numbers { flex-wrap: wrap; } }
"""


def _e(value) -> str:
    return html.escape(str(value), quote=True)


def _verdict_class(verdict: str) -> str:
    return verdict if verdict in ("better", "worse") else "neutral"


def _dots(row) -> str:
    if row is None:
        return '<span class="muted">-</span>'
    on, off = row["passed"], row["runs"] - row["passed"]
    dots = '<span class="dot on"></span>' * on + '<span class="dot off"></span>' * off
    return (f'<span class="dots" role="img" aria-label="{on} of {row["runs"]} runs passed">{dots}'
            f'<span class="count">{on}/{row["runs"]}</span></span>')


def _setup_block(name: str, summary: dict) -> str:
    broken = (f'<div class="small worse">{_e(_runs(summary["broken"]))} broken, left out of cost and time</div>'
              if summary["broken"] else "")
    split = "".join(f'<div class="small muted">{_e(label)}: {_e(summary[f"{side}_passed"])} of {_e(summary[f"{side}_runs"])}</div>'
                    for side, label in (("visible", "visible tests passed"), ("hidden", "hidden tests passed")) if summary[f"{side}_runs"])
    return (f'<div class="setup"><h3>{_e(name)}</h3><div class="numbers">'
            f'<div class="number"><span class="big">{_e(summary["passed"])} of {_e(summary["runs"])}</span><span class="small">runs passed</span></div>'
            f'<div class="number"><span class="big">{_e(_money(summary["cost"]))}</span><span class="small">cost a run</span></div>'
            f'<div class="number"><span class="big">{_e(_minutes(summary["minutes"]))}</span><span class="small">minutes a run</span></div>'
            f"</div>{split}{broken}</div>")


def _cell(row, key: str) -> str:
    if row is None or row[key] is None:
        return '<td class="small muted">-</td>'
    return f'<td class="small">{_e(_money(row[key]) if key == "cost" else _minutes(row[key]))}</td>'


def render_html(card: dict) -> str:
    a, b = card["a"], card["b"]
    subtitle = f"A is {_e(a['label'])}, B is {_e(b['label'])}" + (f" · suite {_e(card['suite'])}" if card["suite"] else "")
    verdicts = "".join(
        f'<li><span class="word {_verdict_class(v["verdict"])}">{_e(v["name"])}: {_e(v["verdict"])}</span>'
        f'<span class="small muted">{_e(v["detail"])}</span></li>' for v in card["verdicts"])
    if card.get("hidden_paired"):
        h = card["hidden_paired"]
        verdicts += (f'<li><span class="word {_verdict_class(h["verdict"])}">{_e(h["name"])}: {_e(h["verdict"])}</span>'
                     f'<span class="small muted">{_e(h["detail"])}</span></li>')
    solved = "".join(f'<li><span class="small muted">{_e(text)}</span></li>' for text in cost_per_solved_lines(card))
    rows = []
    for item in card["table"]:
        flag = "" if item["compared"] else ' <span class="small muted">(not compared)</span>'
        cells = "".join(_cell(item[side], key) for key in ("cost", "minutes") for side in ("a", "b"))
        rows.append(f"<tr><td>{_e(item['task'])}{flag}</td><td>{_dots(item['a'])}</td><td>{_dots(item['b'])}</td>{cells}</tr>")
    table = ("<table><thead><tr><th>Task</th><th>Passed in A</th><th>Passed in B</th><th>Cost in A</th><th>Cost in B</th>"
             "<th>Minutes in A</th><th>Minutes in B</th></tr></thead><tbody>" + "".join(rows) + "</tbody></table>"
             if rows else '<p class="muted">No runs to show.</p>')
    notes = "".join(f"<li>{_e(w)}</li>" for w in card["warnings"])
    how = (f'<div class="how">{"".join(f"<p>{_e(text)}</p>" for text in RULE)}'
           f'<p>Runs: {_e(a["runs"])} in A and {_e(b["runs"])} in B; {_e(len(card["compared"]))} tasks are in both. '
           f'Model: {_e(", ".join(card["models"]) or "not recorded")}. The numbers at the top use all of a setup\'s own runs (cost and time only its unbroken ones); '
           f'the verdicts use only the tasks both have.</p>'
           + (f'<p class="accent">Warnings</p><ul>{notes}</ul>' if notes else '<p class="muted">No warnings.</p>') + "</div>")
    return ('<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8">'
            '<meta name="viewport" content="width=device-width, initial-scale=1">'
            f"<title>Bench card: {_e(a['label'])} against {_e(b['label'])}</title><style>{CSS}</style></head><body>"
            f'<h1>{_e(a["label"])} <span class="muted">against</span> {_e(b["label"])}</h1><div class="small muted">{subtitle}</div>'
            f'<p><strong>Value ({_e(card["value"]["status"])}):</strong> {_e(card["value"]["detail"])}</p>'
            f'<div class="setups">{_setup_block("A: " + a["label"], a)}{_setup_block("B: " + b["label"], b)}</div>'
            f'<h2>B compared with A</h2><ul class="verdicts">{verdicts}</ul>'
            f'<h2>Cost per solved task</h2><ul class="verdicts">{solved}</ul>'
            f"<h2>Task by task</h2>{table}"
            f'<h2>How to read this</h2>{how}</body></html>\n')


def run_card(label_a: str, label_b: str, *, results: Path | None = None, suite: str | None = None, html_file: Path | None = None) -> str:
    """The card's text; with `html_file` the page is written there too."""
    card = build_card(load_runs(label_a, results, suite), load_runs(label_b, results, suite), suite)
    if html_file is not None:
        html_file = Path(html_file)
        html_file.parent.mkdir(parents=True, exist_ok=True)
        html_file.write_text(render_html(card), encoding="utf-8")
    return render_text(card)
