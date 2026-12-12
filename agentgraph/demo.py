"""A made-up Snapshot for developing and demonstrating the view without live data."""
from __future__ import annotations

import time

from .contract import POOL, Agent, Event, Node, Objective, Session, Snapshot, TaskGraph, group_of
from .contract import Artifact, ArtifactInput

_ROSTER = [
    ("orchestrator", "Claude Fable 5.2 Fast", "high"),
    ("explorer", "Claude Haiku 5.5", "max"),
    ("researcher", "GPT-6.2 Astra Fast", "high"),
    ("oracle", "GPT-6.2 Astra Fast", "high"),
    ("oracle-lite", "Gemini 4 Carbon", "high"),
    ("councillor-fable", "Claude Fable 5.2", "high"),
    ("councillor-astra", "GPT-6.2 Astra", "high"),
    ("councillor-carbon", "Gemini 4 Carbon", "high"),
    ("council", "Claude Opus 5.5", "high"),
    ("impl-openai", "GPT-6.2 Sol Ultrafast", "high"),
    ("impl-claude", "Claude Opus 5.5 Fast", "xhigh"),
    ("impl-hard", "Claude Fable 5.2 Fast", "high"),
    ("designer", "GPT-6.1 Sol Ultrafast", "high"),
    ("verifier", "GPT-6.2 Astra Fast", "high"),
    ("reviewer", "GPT-6.2 Astra Ultrafast", "high"),
]


def demo_snapshot(now: float | None = None) -> Snapshot:
    now = time.time() if now is None else now
    t0 = now - 780  # the run started 13 minutes ago

    roster = [Agent(name, model, effort, group_of(name), POOL.get(name)) for name, model, effort in _ROSTER]
    models = {name: (model, effort) for name, model, effort in _ROSTER}

    def session(sid, agent, title, busy, start, end, cost, tin, tout, parent="ses_root"):
        model, effort = models[agent]
        return Session(sid, parent, agent, title, model, effort, busy, t0 + start, t0 + end, cost, tin, tout, "/work/api")

    root = session("ses_root", "orchestrator", "Add per-user rate limiting", True, 0, 778, 2.41, 5200, 14100, parent=None)
    # The main chat is long: near the point where the rollover asks it to roll over (DEMO_ROLLOVER), so its context arc
    # shows the tick and the cost signals have something to say.
    root.context, root.wear = DEMO_CONTEXT, _demo_wear()
    sessions = [
        session("ses_a", "explorer", "Map route handlers and middleware", False, 10, 90, 0.04, 310, 1900),
        session("ses_b", "researcher", "Token bucket vs sliding window", False, 12, 205, 0.61, 480, 6200),
        session("ses_c", "oracle", "Choose limiter algorithm and storage", False, 210, 300, 0.92, 350, 4100),
        session("ses_d", "impl-openai", "Limiter core module", False, 305, 520, 0.38, 900, 8800),
        session("ses_e", "impl-openai", "Config and env wiring", False, 305, 410, 0.12, 400, 2600),
        session("ses_f", "impl-openai", "Middleware integration", False, 305, 600, 0.44, 950, 9100),
        session("ses_g", "impl-claude", "Middleware integration (escalated)", True, 605, 776, 1.35, 2100, 15800),
        session("ses_h", "designer", "429 error page", True, 420, 777, 0.09, 600, 5200),
        session("ses_i", "reviewer", "Review the combined change", False, 545, 575, 0.21, 700, 3100),
        session("ses_j", "explorer", "Find where the 429 page is served", True, 690, 777, 0.31, 520, 3300),
        # The implementer loops (implloops.py): one in every stage. `ses_d` is done, `ses_e` waits for its verifier,
        # `ses_f` is stuck, `ses_g` is in a debug round, `ses_k` implements, `ses_l` is being verified.
        session("ses_vd", "verifier", "verify: Limiter core module", False, 525, 560, 0.07, 300, 900),
        session("ses_vf", "verifier", "verify: Middleware integration", False, 605, 640, 0.09, 400, 1100),
        session("ses_vg", "verifier", "verify: Middleware integration (escalated)", False, 700, 720, 0.05, 280, 700),
        session("ses_k", "impl-openai", "Rate limit docs", True, 740, 777, 0.03, 120, 900),
        session("ses_l", "impl-claude", "Redis script tests", False, 600, 740, 0.22, 800, 4100),
        session("ses_vl", "verifier", "verify: Redis script tests", True, 745, 777, 0.02, 150, 300),
    ]

    def node(nid, ntype, agent, goal, status, deps=(), scope=(), done_when="", attempts=0, tiers=None,
             evidence="", sess=None, start=None, end=None):
        return Node(nid, ntype, agent, goal, status, list(deps), list(scope), done_when, attempts,
                    list(tiers if tiers is not None else ([agent] if attempts else [])), evidence, sess,
                    None if start is None else t0 + start, None if end is None else t0 + end)

    nodes = [
        node("n1", "research", "explorer", "Map every public route handler and the middleware chain", "passed",
             done_when="Handlers listed with file:line", attempts=1,
             evidence="14 handlers in src/routes; chain in src/app.ts:40", sess="ses_a", start=10, end=90),
        node("n2", "research", "researcher", "Compare token bucket and sliding window for bursty clients", "passed",
             done_when="Recommendation with sources", attempts=1,
             evidence="Token bucket fits burst allowance; 3 sources", sess="ses_b", start=12, end=205),
        node("n3", "decision", "oracle", "Choose the algorithm and where counters live", "passed", deps=("n1", "n2"),
             done_when="Decision with interface sketch", attempts=1,
             evidence="Token bucket, Redis counters, limiter interface agreed", sess="ses_c", start=210, end=300),
        node("n4", "implement", "impl-openai", "Limiter core: bucket math and Redis script", "passed", deps=("n3",),
             scope=("src/limiter/", "tests/limiter/"), done_when="pytest tests/limiter -q", attempts=3,
             evidence="18 passed in 1.2s", sess="ses_d", start=305, end=520),
        node("n5", "implement", "impl-openai", "Config keys and env wiring", "passed", deps=("n3",),
             scope=("src/config.py", ".env.example"), done_when="pytest tests/config -q", attempts=1,
             evidence="6 passed", sess="ses_e", start=305, end=410),
        node("n6", "implement", "impl-claude", "Apply the limiter in the middleware chain", "running", deps=("n3",),
             scope=("src/app.ts", "src/middleware/"), done_when="npm test -- middleware", attempts=5,
             tiers=("impl-openai", "impl-claude"),
             evidence="2 of 9 failing: headers missing on 429 (same failure twice, escalated)",
             sess="ses_g", start=305),
        node("n7", "design", "designer", "429 error page and retry-after message", "running", deps=("n3",),
             scope=("web/errors/",), done_when="Page renders at 3 widths; copy reviewed", attempts=1,
             sess="ses_h", start=420),
        node("n8", "join", "orchestrator", "Combine the lanes and run the integration tests", "pending",
             deps=("n4", "n5", "n6", "n7"), done_when="npm run test:integration"),
        node("n9", "gate", "reviewer", "Independent review of the combined change", "failed", deps=("n8",),
             done_when="No critical or major findings", attempts=1,
             evidence="2 major findings: no Retry-After on 429; error page omits the retry time",
             sess="ses_i", start=545),
        node("n10", "human", "user", "Approve the default limits before rollout", "pending", deps=("n9",),
             done_when="User confirms limits"),
        node("n11", "check", "orchestrator", "Full test suite, typecheck and lint", "pending", deps=("n10",),
             done_when="npm run ci"),
    ]

    by_id = {n.id: n for n in nodes}
    artifact_root = ".opencode/artifacts/add-rate-limit"
    for nid, artifact_id, filename in (
        ("n1", "route-map", "route-map.md"),
        ("n2", "recommendation", "recommendation.md"),
        ("n3", "decision", "decision.md"),
        ("n4", "limiter", "limiter.md"),
        ("n5", "configuration", "configuration.md"),
        ("n9", "findings", "findings.md"),
    ):
        producer = by_id[nid]
        producer.artifacts = [Artifact(artifact_id, f"{artifact_root}/{nid}/r1/{filename}", 1)]
    for nid in ("n4", "n5", "n6", "n7"):
        by_id[nid].scope.append(f"{artifact_root}/{nid}/")
        by_id[nid].inputs = [ArtifactInput("n3", "decision", 1)]
    by_id["n3"].inputs = [ArtifactInput("n1", "route-map", 1), ArtifactInput("n2", "recommendation", 1)]
    by_id["n8"].inputs = [ArtifactInput(nid, artifact.id, artifact.revision)
                          for nid in ("n4", "n5", "n6", "n7") for artifact in by_id[nid].artifacts]
    for pattern, ids in (
        ("parallel", ("n1", "n2", "n4", "n5", "n6", "n7")),
        ("synthesize", ("n3", "n8")),
        ("evaluate", ("n9",)),
        ("chain", ("n10", "n11")),
    ):
        for nid in ids:
            by_id[nid].pattern = pattern
    # The decision accepted the route map; it would otherwise go back to n1.
    by_id["n3"].feedback_to = ["n1"]
    by_id["n9"].feedback_to = ["n4", "n5", "n6", "n7"]
    # The gate refuted the first combined change and sent n6 and n7 back with
    # its findings; the join waits for the rework.
    by_id["n9"].verdict = "refuted"
    for nid in ("n6", "n7"):
        by_id[nid].inputs.append(ArtifactInput("n9", "findings", 1))
    by_id["n4"].baseline = "0 of 18 passing (tests written first)"
    by_id["n4"].outputs = "Limiter.check(user_id) -> Decision; Redis key rl:{user}"
    by_id["n4"].changed_paths = ["src/limiter/bucket.py", "src/limiter/redis.lua", "tests/limiter/test_bucket.py"]
    by_id["n5"].status = "returned"  # the implementer reports PASS; the orchestrator has not evaluated it yet
    by_id["n5"].finished = None
    by_id["n6"].baseline = "5 of 9 passing"
    by_id["n6"].failure_kind = "code"
    by_id["n6"].stalled = True

    def event(at, node_id, name, note=""):
        return Event(t0 + at, node_id, name, note)

    events = [
        event(0, "", "declared", "11 nodes, 7 waves"),
        event(10, "n1", "dispatched", "explorer"),
        event(12, "n2", "dispatched", "researcher"),
        event(90, "n1", "evaluated", "passed"),
        event(205, "n2", "evaluated", "passed"),
        event(210, "n3", "dispatched", "oracle"),
        event(300, "n3", "evaluated", "passed"),
        event(305, "n4", "dispatched", "impl-openai"),
        event(305, "n5", "dispatched", "impl-openai"),
        event(305, "n6", "dispatched", "impl-openai"),
        event(410, "n5", "returned", "PASS claimed: 6 passed; awaiting evaluation"),
        event(420, "n7", "dispatched", "designer"),
        event(470, "n6", "retried", "2 of 9 failing: headers missing on 429"),
        event(520, "n4", "evaluated", "passed: 18 passed after 3 attempts"),
        event(545, "n9", "dispatched", "reviewer"),
        event(575, "n9", "evaluated", "refuted: no Retry-After on 429; error page omits the retry time"),
        event(576, "n6", "retried", "sent back by n9 with findings r1"),
        event(576, "n7", "retried", "sent back by n9 with findings r1"),
        event(600, "n6", "escalated", "same failure twice: impl-openai -> impl-claude"),
        event(605, "n6", "dispatched", "impl-claude"),
    ]

    graph = TaskGraph("/work/api/.opencode/graph/add-rate-limit.json", "add-rate-limit",
                      "Add per-user rate limiting to the public API", "running", t0, now - 5, nodes, events,
                      "ses_root")
    graph.objectives = [
        Objective("o1", "Requests over the limit get a 429 with Retry-After", ["n4", "n6"]),
        Objective("o2", "Limits are configurable per environment", ["n5"]),
        Objective("o3", "Users see a clear error page", ["n7"]),
        Objective("o4", "No regression in the existing suite", ["n11"]),
    ]
    return Snapshot(now, roster, root, sessions, [graph], [])


def demo_loop_reads(now: float | None = None) -> dict[str, dict]:
    """What `chatfeed.loop_reads` gives for the demo's verifier sessions: passes sent and the last verdict."""
    return {"ses_vd": {"passes": 2, "verdict": "PASS"}, "ses_vf": {"passes": 3, "verdict": "FAIL"},
            "ses_vg": {"passes": 1, "verdict": "FAIL"}, "ses_vl": {"passes": 1, "verdict": None}}


def demo_setup() -> dict:
    """The snapshot's `setup` object for the demo: sample names only, no file is read."""
    return {"preset": "normal", "presets": ["ultra-fast", "fast", "normal"], "override": None,
            "saved": [{"name": "cheap-week", "saved": "2026-11-12T09:30:00Z", "preset": "fast", "rev": "0123456789abcdef"},
                      {"name": "full-power", "saved": "2026-11-18T16:05:00Z", "preset": "normal",
                       "rev": "fedcba9876543210"}],
            "undo": None,
            "models": ["anthropic/claude-sonnet-4-5#high", "anthropic/claude-haiku-4-5", "openai/gpt-5.1#medium",
                       "google/gemini-2.5-pro", "anthropic/claude-fable-5-2#high", "openai/gpt-6.2-astra#high",
                       "google/gemini-4-carbon#high"],
            "agent_models": {"orchestrator": "anthropic/claude-sonnet-4-5#high", "explorer": "anthropic/claude-haiku-4-5",
                             "fixer": "openai/gpt-5.1#medium", "oracle": "google/gemini-2.5-pro"},
            "council": {"preset": "ideas", "seats": [
                {"name": "councillor-fable", "key": "fable", "model": "anthropic/claude-fable-5-2#high"},
                {"name": "councillor-astra", "key": "astra", "model": "openai/gpt-6.2-astra#high"},
                {"name": "councillor-carbon", "key": "carbon", "model": "google/gemini-4-carbon#high"}]}}


def demo_mode() -> dict:
    """The snapshot's `mode` object for the demo: Ask, as a fresh install has it; no file is read."""
    return {"mode": "ask", "updated": None}


_DEMO_TREE = {
    "toolkit": {"": [("dir", "docs"), ("dir", "skills"), ("dir", "structure"), ("file", "README.md", 1200)],
                "docs": [("file", "overview.md", 800)], "skills": [], "structure": []},
    "project": {"": [("dir", "src"), ("dir", "tests"), ("file", "README.md", 640), ("file", "pyproject.toml", 310)],
                "src": [("file", "api.py", 2100), ("file", "limits.py", 900)], "tests": [("file", "test_limits.py", 700)]},
}
_DEMO_TEXT = "Sample file for the demo.\nNothing here is read from your disk.\n"


def demo_files(op: str, root: str, path: str = "") -> dict:
    """What `filesview` answers for the demo: a small fixed tree for each root; no file is read."""
    from .filesview import FilesError, LABELS
    tree = _DEMO_TREE.get(root)
    if tree is None:
        raise FilesError('the root must be "toolkit" or "project"')
    folder = "/".join(part for part in path.split("/") if part not in ("", "."))
    if op == "list":
        if folder not in tree:
            raise FilesError("there is no such folder", 404)
        entries = []
        for item in tree[folder]:
            name = item[1]
            entry = {"name": name, "path": f"{folder}/{name}" if folder else name, "kind": item[0]}
            if item[0] == "file":
                entry["size"] = item[2]
            entries.append(entry)
        return {"ok": True, "root": root, "path": folder, "label": LABELS[root], "entries": entries, "truncated": False}
    parent, _, name = folder.rpartition("/")
    for item in tree.get(parent, []):
        if item[0] == "file" and item[1] == name:
            return {"ok": True, "root": root, "path": folder, "size": len(_DEMO_TEXT), "truncated": False,
                    "text": _DEMO_TEXT}
    raise FilesError("there is no such file", 404)


def demo_spend(document: dict) -> dict:
    """The snapshot's `spend` object for the demo: a sample limit, near its warning, and the split of the demo's own
    costs (the root session against every other one); no file is read. Like `spend.annotate` for a live source, it also
    writes the demo's cost signals into `document` beside it (`demo_signals`)."""
    root = (document.get("root") or {}).get("cost") or 0.0
    total = (document.get("totals") or {}).get("cost") or 0.0
    limit = 10.0
    demo_signals(document)
    return {"limit": limit, "warn": 9.0, "rate": 4.2, "chat": round(root, 6), "workers": round(max(0.0, total - root), 6)}


DEMO_CONTEXT = 138_000   # tokens in the demo's main chat
DEMO_ROLLOVER = 150_000  # where the demo's main chat is asked to roll over (the rollover plugin's default ask_at)
DEMO_TURN_EVERY = 240    # seconds: the demo's main chat ends a turn this often, so its cache is always warm (5:00 to 1:00)


def _demo_wear() -> dict:
    """The demo main chat's `wear`, in the shape `sources` reads for a live one."""
    return {"context": DEMO_CONTEXT, "window": 200_000, "window_known": True, "compact_at": 180_000, "summaries": 0,
            "turns": 31, "turns_since_summary": 31, "history": [12_000, 41_000, 66_000, 87_000, 104_000, 121_000, DEMO_CONTEXT],
            "per_turn": {"start": 0.04, "recent": 0.09}, "level": "long"}


def demo_signals(document: dict, now: float | None = None) -> dict:
    """The demo's cost signals (WEB_API.md section 1), written into `document`: a warm cache counting down from the
    demo's own clock (the last turn ended at the last multiple of DEMO_TURN_EVERY seconds), a rollover threshold the
    main chat is near and covered by, a store, and a sample cost check found at the start of the minute. Nothing is read."""
    now = document.get("generated") if now is None else now
    now = float(now) if isinstance(now, (int, float)) and not isinstance(now, bool) else time.time()
    last = now - now % DEMO_TURN_EVERY
    document["cache"] = {"busy": False, "last_turn_end": last, "cache_seconds": 300, "context": DEMO_CONTEXT,
                         "cold_cost": 0.41}
    document["rollover"] = {"threshold": DEMO_ROLLOVER, "source": "default", "covered": True}
    document["store_found"] = True
    document["cost_check"] = {"verdict": "worse", "worse": 1, "checked": int(now - now % 60), "outliers": [
        {"label": "rollovers", "verdict": "worse", "line": "rollovers: worse (3 a day, was 1)"},
        {"label": "cold share", "verdict": "better", "line": "cold share: better (12% of turns, was 20%)"}]}
    return document


# --- the example chat of each demo session ---------------------------------------------

# Each script lists (seconds before now, kind, text or tool name, tool status). A busy session's script ends on
# what it is doing now; a finished session gets the generic one.
_WORKING = {
    "ses_root": [
        (700, "user", "Add per-user rate limiting to the public API", None),
        (690, "reasoning", "Two lanes are done. The middleware lane failed twice, so it moves up a tier.\nThe error page lane is still running.", None),
        (680, "text", "Escalating the middleware work to impl-claude and waiting for the error page.", None),
        (676, "tool", "subagent", "completed"),
        (20, "reasoning", "Both lanes are working. Nothing to decide until one of them returns.", None),
        (5, "tool", "subagent", "running"),
    ],
    "ses_g": [
        (200, "user", "Apply the limiter in the middleware chain. Same failure twice: headers are missing on a 429.", None),
        (190, "reasoning", "The 429 path returns before the header middleware runs.\nMove the Retry-After header into the limiter's own reply.", None),
        (150, "text", "Found it: the limiter answers before the header step. I am setting Retry-After there and rerunning the middleware tests.", None),
        (140, "tool", "read", "completed"),
        (120, "tool", "edit", "completed"),
        (6, "tool", "shell", "running"),
    ],
    "ses_h": [
        (300, "user", "429 error page and retry-after message", None),
        (280, "tool", "read", "completed"),
        (240, "text", "The page shows a generic message. It needs the retry time from the header.", None),
        (3, "reasoning", "Check the three widths before writing the copy.\nThe retry time can be read from the Retry-After header.", None),
    ],
    "ses_j": [
        (90, "user", "Find where the 429 error page is served and which handler sets Retry-After.", None),
        (80, "reasoning", "Search the handlers for the header name first.", None),
        (40, "tool", "read", "completed"),
        (4, "tool", "grep", "running"),
    ],
}

# The brief each loop session was given (its first message): made up, in the shape the orchestrator writes one.
_BRIEFS = {
    "ses_d": "Goal: the limiter core: token bucket maths and the Redis script.\nScope: src/limiter/, tests/limiter/.\n"
             "Success: pytest tests/limiter -q passes.\nContext: decision.md picked a token bucket with Redis counters; "
             "the limiter interface is Limiter.check(user_id) -> Decision.",
    "ses_e": "Goal: config keys and env wiring for the limiter.\nScope: src/config.py, .env.example.\nSuccess: pytest tests/config -q.",
    "ses_f": "Goal: apply the limiter in the middleware chain.\nScope: src/app.ts, src/middleware/.\nSuccess: npm test -- middleware.",
    "ses_g": "Goal: apply the limiter in the middleware chain (retry on a higher tier). Same failure twice: headers are missing on a 429.\n"
             "Scope: src/app.ts, src/middleware/.\nSuccess: npm test -- middleware.\nFindings from the verifier are sent back to this session.",
    "ses_k": "Goal: document the new limits in docs/rate-limits.md.\nScope: docs/.\nSuccess: the page lists every limit key.",
    "ses_l": "Goal: tests for the Redis script.\nScope: tests/limiter/.\nSuccess: pytest tests/limiter -q.",
    "ses_vd": "Verify: Limiter core module. Rerun pytest tests/limiter -q and read the diff against the scope. End with VERDICT: PASS or VERDICT: FAIL.",
    "ses_vf": "Verify: Middleware integration. Rerun npm test -- middleware. End with VERDICT: PASS or VERDICT: FAIL.",
    "ses_vg": "Verify: Middleware integration (escalated). Rerun npm test -- middleware. End with VERDICT: PASS or VERDICT: FAIL.",
    "ses_vl": "Verify: Redis script tests. Rerun pytest tests/limiter -q. End with VERDICT: PASS or VERDICT: FAIL.",
}

# What a busy worker is doing now in the demo, for the detail: (target of its running tool, a made-up one).
_WORKER_NOW = {"ses_g": "npm test -- middleware", "ses_j": "Retry-After"}


def _generic(title):
    return [
        (200, "user", title, None),
        (190, "reasoning", "Read the relevant files first, then answer.", None),
        (180, "tool", "read", "completed"),
        (170, "tool", "grep", "completed"),
        (150, "text", "Done. The result is written to the task's output.", None),
    ]


DEMO_SIDE = "ses_demoside"


def demo_sidechat() -> dict:
    """The snapshot's `sidechat` object for the demo: a fixed sample, nothing is read or called."""
    return {"installed": True, "session": DEMO_SIDE, "model": "openai/gpt-6-luna", "busy": False, "spent": 0.0042}


def demo_side_answer() -> dict:
    """What `agentgraph sidechat ask --demo` returns: a fixed sample answer, no call is made."""
    return {"answer": "n6 (the middleware lane) is retrying on a higher tier after failing the same test twice; "
                      "n4 passed. The brief does not show why n6 fails beyond its own evidence line.",
            "session": DEMO_SIDE, "model": "openai/gpt-6-luna", "fallback": False,
            "brief": {"chars": 6200, "full": True, "task": "add-rate-limit",
                      "sections": {"graph": 2900, "artifacts": 410, "chat": 2600}, "files": 0},
            "cost": 0.0021, "tokens": {"input": 3, "output": 61, "cache_write": 2200, "cache_read": 0}, "tools": 0,
            "spent": 0.0042, "seconds": 2.4}


def demo_side_brief() -> dict:
    return {"chars": 6200, "limit": 24000, "full": True, "task": "add-rate-limit",
            "sections": {"graph": 2900, "artifacts": 410, "chat": 2600}, "files": 0, "question_chars": 20,
            "session": DEMO_SIDE}


def demo_chat(session_id, now: float | None = None) -> dict | None:
    """The example chat of a demo session as a feed (see chatfeed.read_chat), or None for another id.
    The same `now` gives the same feed."""
    now = time.time() if now is None else now
    if session_id == DEMO_SIDE:
        return {"session": DEMO_SIDE, "agent": "side-chat", "busy": False, "truncated": False, "more": False,
                "warning": None,
                "items": [{"kind": "user", "time": round(now - 120, 3), "text": "Why is n6 stuck?", "cut": False},
                          {"kind": "text", "time": round(now - 118, 3), "cut": False,
                           "text": demo_side_answer()["answer"]}]}
    snap = demo_snapshot(now)
    session = next((s for s in [snap.root, *snap.sessions] if s is not None and s.id == session_id), None)
    if session is None:
        return None
    script = _WORKING.get(session.id) if session.busy else None
    script = script or _generic(session.title)
    if session.id in _BRIEFS:
        script = [(ago, kind, _BRIEFS[session.id] if kind == "user" and i == 0 else value, status)
                  for i, (ago, kind, value, status) in enumerate(script)]
    items = []
    for ago, kind, value, status in script:
        item = {"kind": kind, "time": round(now - ago, 3)}
        if kind == "tool":
            item.update(name=value, status=status)
        else:
            item.update(text=value, cut=False)
        items.append(item)
    return {"session": session.id, "agent": session.agent, "busy": session.busy, "items": items,
            "truncated": False, "more": False, "warning": None}


def demo_activity(now: float | None = None, *, detail: bool = True) -> dict[str, dict]:
    """`activity` of each busy demo session, from the last item of its chat, each with a zone and a status and,
    with `detail`, a made-up target. The hub's also carries a made-up trail (web, terminal, files, search,
    spawn; one failed)."""
    from .chatfeed import activity_of
    now = time.time() if now is None else now
    snap = demo_snapshot(now)
    found = {}
    for session in [snap.root, *snap.sessions]:
        feed = demo_chat(session.id, now) if session is not None and session.busy else None
        activity = activity_of(feed["items"][-1]) if feed and feed["items"] else None
        if activity is not None:
            found[session.id] = activity
    from .chatfeed import zone_of
    for sid, base in found.items():  # every busy worker: a zone and a status, with `detail` a target; never a trail
        if sid == "ses_root":
            continue
        base["zone"] = "thinking" if base.get("kind") == "reasoning" else zone_of(base.get("tool")) if base.get("kind") == "tool" else None
        if base["zone"] is None:
            del base["zone"]
        base["status"] = "running" if base.get("kind") == "tool" else None
        if detail:
            base["target"] = _WORKER_NOW.get(sid) if base.get("kind") == "tool" else None
    root = snap.root
    if root is not None and root.id in found and found[root.id].get("kind") == "tool":
        found[root.id].update(zone="spawn", status="running")
        if detail:
            trail = (("web", "webfetch", "docs.example.com/guide/rate-limits", "completed", 2.1, 70),
                     ("terminal", "shell", "npm test -- limiter", "completed", 8.4, 150),
                     ("files", "read", "~/project/src/limiter.ts", "completed", 0.2, 190),
                     ("search", "grep", "Retry-After", "error", 0.4, 260),
                     ("spawn", "subagent", "explorer: map the limiter middleware", "completed", 41.0, 680))
            found[root.id].update(
                target="explorer: add the 429 page", recent=[
                    {"zone": zone, "tool": tool, "target": target, "status": status, "time": round(now - ago, 3),
                     "seconds": seconds} for zone, tool, target, status, seconds, ago in trail])
    return found


# ---- the demo's loops: made-up values, nothing is read or written (`GET /api/loops`, `GET /api/loop/run` of a demo server) ----
_DEMO_FLOWS = (("watch-build", "impl-openai", "Keep the build green: look at it now and then and fix what broke."),
               ("nightly-review", "impl-claude", "Spend the night tidying: small fixes only, one at a time."))
_DEMO_RUNS = {"20261123-080000-a1b2": "watch-build", "20261123-064500-c3d4": "nightly-review"}


def demo_flows() -> list[dict]:
    """The structure's `flows` for the demo: two agents each with a loop on itself (the only loops that can run)."""
    return [{"id": name, "path": [agent, agent], "text": text, "name": None, "command": None, "rev": "0123456789abcdef", "source": "drawn", "stats": None}
            for name, agent, text in _DEMO_FLOWS]


def _demo_settings(flow: str) -> dict:
    """Valid settings, defaults filled in, as `looprun.validate` would give them."""
    common = {"version": 1, "flow": flow, "check": {"command": "make test", "timeout": 300, "inconclusive_codes": [75]}, "session": "reuse", "allow_asks": False}
    if flow == "watch-build":
        return {**common, "goal": "Keep the build green.", "limits": {"attempts": 3, "attempt_seconds": 600, "cost": 3},
                "timing": {"kind": "interval", "for": 7200, "every": 600, "watch": "make -q build", "watch_seconds": 60, "wake_codes": [10],
                           "done_codes": [11], "stop_on_fail": False, "cache_seconds": 300}}
    return {**common, "goal": "Tidy the code base, one small fix at a time.", "check": {**common["check"], "command": "make lint"},
            "limits": {"attempts": 6, "attempt_seconds": 900, "cost": 4},
            "timing": {"kind": "timebox", "for": 14400, "min_attempt_seconds": 60, "cache_seconds": 300}}


def _demo_state(run_id: str, now: float) -> dict:
    flow = _DEMO_RUNS[run_id]
    counts = {"idle": 2, "woken": 3, "skipped": 0, "failed": 0}
    if flow == "watch-build":  # running: started 50 minutes ago, ends in 70 minutes, wakes every 10 minutes, the next one in a few minutes
        anchor = now - 3000
        timing = {"kind": "interval", "anchor": anchor, "deadline": anchor + 7200, "end": "for 7200 seconds", "every": 600, "ticks_limit": None, "phase": "waiting",
                  "next_k": 5, "next_at": now + 250, "tick": None, "wake": None, "counts": {"idle": 2, "woken": 3, "skipped": 0, "failed": 0}, "watch_errors": 0,
                  "idle_run": 0, "last": {"k": 4, "result": "wake_passed", "at": now - 350}, "ticks": [], "spend_by_day": {}, "last_turn": {}, "wakes": 3}
        return {"flow": flow, "status": "running", "reason": "", "goal": "Keep the build green.", "created": anchor, "ended": None, "limits": {"attempts": 3, "cost": 3, "attempt_seconds": 600},
                "totals": {"cost": 0.42, "seconds": 410}, "attempts": [], "timing": timing, "trial": False, "passed_by": None, "waiting": None}
    anchor = now - 5400  # paused: started 90 minutes ago for four hours, stopped on request
    timing = {"kind": "timebox", "anchor": anchor, "deadline": anchor + 14400, "end": "for 14400 seconds", "every": None, "ticks_limit": None, "phase": None,
              "next_k": 0, "next_at": None, "tick": None, "wake": None, "counts": counts, "watch_errors": 0, "idle_run": 0, "last": None, "ticks": [], "spend_by_day": {},
              "last_turn": {}, "wakes": None}
    return {"flow": flow, "status": "paused", "reason": "paused on request after the step it was on", "goal": "Tidy the code base, one small fix at a time.", "created": anchor,
            "ended": None, "limits": {"attempts": 6, "cost": 4, "attempt_seconds": 900}, "totals": {"cost": 1.1, "seconds": 2300}, "attempts": [], "timing": timing,
            "trial": False, "passed_by": None, "waiting": None}


def _demo_row(run_id: str, now: float) -> dict:
    state = _demo_state(run_id, now)
    timing = {key: state["timing"].get(key) for key in ("kind", "every", "phase", "next_at", "deadline", "end", "ticks_limit", "counts", "last", "spend_by_day", "anchor", "wakes")}
    waiting = "waiting for the next tick" if state["status"] == "running" else None
    return {"run": run_id, "flow": state["flow"], "status": state["status"], "reason": state["reason"], "live": state["status"] == "running", "attempts": 0,
            "limit": state["limits"]["attempts"], "cost": state["totals"]["cost"], "seconds": state["totals"]["seconds"], "created": state["created"], "ended": None,
            "goal": state["goal"], "check": "make test" if state["flow"] == "watch-build" else "make lint", "last_check": None, "passed_by": None, "waiting": None,
            "answered": False, "trial": False, "settings_sha256": "0" * 64, "timing": {**timing, "waiting": waiting}}


def demo_loops(now: float | None = None) -> dict:
    """`GET /api/loops` for the demo: both loops saved, one run of each (newest first): an interval loop running and a time-boxed one paused."""
    now = time.time() if now is None else now
    loops = [{"flow": flow["id"], "name": "", "path": flow["path"], "agent": flow["path"][0], "runnable": True, "reason": "", "settings": _demo_settings(flow["id"]),
              "problem": "", "rev": "0123456789abcdef", "versions": []} for flow in demo_flows()]
    return {"project": "/work/api", "scratch": False, "loops": loops, "orphans": [], "runs": [_demo_row(run_id, now) for run_id in _DEMO_RUNS]}


def demo_run(run_id: str, now: float | None = None) -> dict | None:
    """`GET /api/loop/run?id=` for the demo: None for an id the demo does not have."""
    if run_id not in _DEMO_RUNS:
        return None
    now = time.time() if now is None else now
    state = _demo_state(run_id, now)
    flow = state["flow"]
    path = next(item["path"] for item in demo_flows() if item["id"] == flow)
    return {"run": {**state, "live": state["status"] == "running", "answered": False, "steps_sha256": "0" * 64, "settings_sha256": "0" * 64},
            "definition": {"settings": _demo_settings(flow), "path": path, "steps": None, "steps_sha256": "0" * 64, "goal": state["goal"], "workdir": "/work/api", "created": state["created"]},
            "attempts": []}
