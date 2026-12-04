"""Implementer loops: an `impl-*` session and its `verify: <same name>` sibling, their stage, the planet each implementer
session has, the first message ("Instructions") of a session and the verdict read from a verifier's last reply.
`Parts` classes run the database tests on the `session_part` layout (December 2026 and later)."""
import http.client
import io
import json
import sqlite3
import tempfile
import threading
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

from agentgraph import chatfeed, implloops, server, snapshot_json
from agentgraph.contract import Agent, Session, Snapshot
from agentgraph.demo import demo_loop_reads, demo_snapshot
from tests.test_chatfeed import MARKER, T0, Db, said, tool

NOW = 10_000.0


def sess(sid, agent, title, *, busy=False, parent="ses_root", created=100.0, updated=None):
    return Session(sid, parent, agent, title, "Model", "high", busy, created, NOW - 60 if updated is None else updated, 0.5, 10, 20)


def loops_of(sessions, reads=None, now=NOW):
    return {item["id"]: item for item in implloops.build(sessions, now, reads)}


class Words(unittest.TestCase):
    def test_a_verdict_is_only_an_explicit_one_or_a_last_line_of_just_the_word(self):
        cases = {
            "All tests pass.\n\nVERDICT: PASS": "PASS",
            "VERDICT: FAIL\nthen later VERDICT: PASS": "PASS",
            "first VERDICT: PASS, but then it broke\nverdict: fail": "FAIL",
            "**VERDICT: FAIL**": "FAIL", "**Verdict:** pass": "PASS", "verdict = Fail": "FAIL",
            "2 of 9 failing.\nFAIL": "FAIL", "Everything is fine.\n\n**PASS**\n": "PASS", "pass.": "PASS", "Details\n  FAIL.  \n\n": "FAIL",
            # nothing is guessed from the words in a sentence
            "Totals: 3 FAIL, 0 PASS": None, "2 of 9 failing. FAIL was expected earlier": None, "It does not PASS": None,
            "no tests ran, FAIL was expected earlier but this reads neutral": None, "FAIL\nbut then I fixed it and rechecked": None,
            "the previous verdict was a FAIL": None, "verdict - PASS": None, "PASS criteria met": None,
            "nothing to see": None, "": None, None: None, "   ": None,
        }
        for text, want in cases.items():
            with self.subTest(text=text):
                self.assertEqual(implloops.verdict_of(text), want)

    def test_titles_labels_and_the_verifier_name(self):
        self.assertEqual(implloops.clean_title("Limiter core (@impl-openai subagent)"), "Limiter core")
        self.assertEqual(implloops.verified_name("verify: Limiter core"), "Limiter core")
        self.assertEqual(implloops.verified_name("Verify:Limiter core (@verifier subagent)"), "Limiter core")
        self.assertIsNone(implloops.verified_name("Limiter core"))
        self.assertIsNone(implloops.verified_name("verify:   "))
        # the match of the `verify:` prefix is not case-sensitive (the name after it is compared as written)
        self.assertEqual(implloops.verified_name("VERIFY: Core"), "Core")
        self.assertEqual(implloops.verified_name("  Verify :Core  "), "Core")
        self.assertEqual(implloops.label_of("Limiter core"), "implementer · Limiter core")
        self.assertEqual(implloops.label_of(""), "implementer")
        long = implloops.label_of("Middleware integration (escalated) for everything")
        self.assertEqual(long, "implementer · Middleware integration…")
        self.assertLessEqual(len(long.split(" · ", 1)[1]), implloops.LABEL_CAP)
        self.assertEqual(implloops.short("x" * 40), "x" * 23 + "…")
        self.assertTrue(implloops.is_implementer("impl-hard") and not implloops.is_implementer("verifier"))


class Grouping(unittest.TestCase):
    def test_a_verifier_belongs_to_the_implementer_of_the_same_name_and_parent(self):
        sessions = [sess("ses_i1", "impl-openai", "Core", created=100), sess("ses_v1", "verifier", "verify: Core", created=200),
                    sess("ses_i2", "impl-claude", "Other", created=110), sess("ses_x", "verifier", "verify: Nobody", created=210),
                    sess("ses_i3", "impl-openai", "Core", parent="ses_elsewhere", created=120)]
        found = loops_of(sessions, {"ses_v1": {"passes": 1, "verdict": "FAIL"}})
        self.assertEqual(set(found), {"ses_i1", "ses_i2", "ses_i3"})  # the unmatched verifier is no loop and no planet
        self.assertEqual(found["ses_i1"]["verifier"]["id"], "ses_v1")
        self.assertEqual(found["ses_i1"]["implementer"]["id"], "ses_i1")
        self.assertIsNone(found["ses_i2"]["verifier"])
        self.assertIsNone(found["ses_i3"]["verifier"])  # another parent: not the same loop
        self.assertEqual({item["name"] for item in found.values()}, {"Core", "Other"})

    def test_a_long_title_pairs_and_only_the_shown_name_is_cut(self):
        title = "Limiter core " + "very long task description " * 8  # about 230 characters
        sessions = [sess("ses_i1", "impl-openai", title), sess("ses_v1", "verifier", "verify: " + title, created=200)]
        found = loops_of(sessions)["ses_i1"]
        self.assertEqual(found["verifier"]["id"], "ses_v1")
        self.assertEqual((len(found["name"]) <= implloops.NAME_CAP, len(found["implementer"]["title"]) <= implloops.NAME_CAP), (True, True))
        self.assertTrue(found["label"].endswith("…") and len(found["label"].split(" · ", 1)[1]) <= implloops.LABEL_CAP)
        # two titles that differ only after the cap are two loops
        other = [sess("ses_a", "impl-openai", "x" * 200 + "A"), sess("ses_va", "verifier", "verify: " + "x" * 200 + "B", created=200)]
        self.assertIsNone(loops_of(other)["ses_a"]["verifier"])

    def test_a_verifier_title_matches_in_any_case(self):
        sessions = [sess("ses_i1", "impl-openai", "Core"), sess("ses_v1", "verifier", "VERIFY: Core", created=200)]
        self.assertEqual(loops_of(sessions)["ses_i1"]["verifier"]["id"], "ses_v1")
        sessions = [sess("ses_i1", "impl-openai", "Core"), sess("ses_v1", "verifier", "verify: core", created=200)]
        self.assertIsNone(loops_of(sessions)["ses_i1"]["verifier"])  # the name itself is compared as written

    def test_a_subagent_title_suffix_does_not_break_the_pairing(self):
        sessions = [sess("ses_i1", "impl-hard", "Core (@impl-hard subagent)"), sess("ses_v1", "verifier", "verify: Core (@verifier subagent)", created=200)]
        self.assertEqual(loops_of(sessions)["ses_i1"]["verifier"]["id"], "ses_v1")

    def test_two_runs_of_one_name_pair_in_order(self):
        sessions = [sess("ses_a", "impl-openai", "Core", created=100, updated=NOW - 400), sess("ses_va", "verifier", "verify: Core", created=200, updated=NOW - 400),
                    sess("ses_b", "impl-openai", "Core", created=300), sess("ses_vb", "verifier", "verify: Core", created=400)]
        found = loops_of(sessions)
        self.assertEqual((found["ses_a"]["verifier"]["id"], found["ses_b"]["verifier"]["id"]), ("ses_va", "ses_vb"))

    def test_every_impl_agent_counts_and_a_planet_is_a_session_not_an_agent(self):
        sessions = [sess(f"ses_{i}", agent, f"Task {i}", busy=True, created=100 + i) for i, agent in enumerate(("impl-openai", "impl-openai", "impl-claude", "impl-hard"))]
        planets = [item["planet"] for item in implloops.build(sessions, NOW)]
        self.assertEqual(len(set(planets)), 4)
        self.assertEqual({p.split("#")[0] for p in planets}, {"impl-openai", "impl-claude", "impl-hard"})

    def test_old_finished_loops_are_not_listed_but_a_working_one_always_is(self):
        old = NOW - implloops.SHOWN_SECONDS - 5
        sessions = [sess("ses_old", "impl-openai", "Old", updated=old), sess("ses_busy", "impl-openai", "Busy", busy=True, updated=old),
                    sess("ses_new", "impl-openai", "New", updated=NOW - 5)]
        self.assertEqual(set(loops_of(sessions)), {"ses_busy", "ses_new"})


class Stages(unittest.TestCase):
    def one(self, impl_busy, ver_busy, passes, verdict, *, verifier=True, age=30, now=NOW):
        sessions = [sess("ses_i", "impl-openai", "Core", busy=impl_busy, updated=now - age)]
        reads = {}
        if verifier:
            sessions.append(sess("ses_v", "verifier", "verify: Core", busy=ver_busy, created=200, updated=now - age))
            # a busy verifier's current pass was already sent: the reader counts it
            reads["ses_v"] = {"passes": passes + (1 if ver_busy else 0), "verdict": verdict}
        return loops_of(sessions, reads, now)["ses_i"]

    def stage(self, loop):
        return loop["stage"], loop["state"], loop["round"], loop["verdict"]

    def test_implement_then_verify_then_debug_then_done(self):
        self.assertEqual(self.stage(self.one(True, False, 0, None, verifier=False)), ("implement", "working", 1, None))
        self.assertEqual(self.stage(self.one(False, True, 0, None)), ("verify", "working", 1, None))
        self.assertEqual(self.stage(self.one(True, False, 1, "FAIL")), ("debug", "working", 2, "FAIL"))
        self.assertEqual(self.stage(self.one(False, True, 1, "FAIL")), ("verify", "working", 2, None))
        self.assertEqual(self.stage(self.one(False, False, 2, "PASS")), ("done", "done", 2, "PASS"))
        self.assertEqual(self.stage(self.one(False, False, 1, "PASS")), ("done", "done", 1, "PASS"))

    def test_between_steps_the_loop_waits_for_the_main_chat(self):
        self.assertEqual(self.stage(self.one(False, False, 0, None, verifier=False)), ("verify", "waiting", 1, None))  # returned: the verifier is next
        self.assertEqual(self.stage(self.one(False, False, 1, "FAIL")), ("debug", "waiting", 2, "FAIL"))  # findings to send back
        self.assertEqual(self.stage(self.one(False, False, 1, None)), ("verify", "waiting", 1, None))  # no verdict in the reply

    def test_a_finished_debug_round_waits_for_the_next_check_and_is_not_stalled_for_it(self):
        def loop(age, impl_updated, ver_updated, passes=1):
            sessions = [sess("ses_i", "impl-openai", "Core", updated=NOW - impl_updated), sess("ses_v", "verifier", "verify: Core", created=200, updated=NOW - ver_updated)]
            return loops_of(sessions, {"ses_v": {"passes": passes, "verdict": "FAIL"}})["ses_i"]
        # the implementer acted after the FAIL: its findings were worked on, the verifier is next
        late = loop(0, 30, 90)
        self.assertEqual((late["stage"], late["state"], late["round"]), ("verify", "waiting", 2))
        long_ago = loop(0, implloops.STALL_SECONDS + 100, implloops.STALL_SECONDS + 200)
        self.assertEqual((long_ago["stage"], long_ago["state"]), ("verify", "waiting"))  # not stuck by the ten-minute rule
        # the verifier acted last: the findings are still to be sent back
        early = loop(0, 90, 30)
        self.assertEqual((early["stage"], early["state"], early["round"]), ("debug", "waiting", 2))
        # three failed rounds are stuck whoever acted last
        self.assertEqual(loop(0, 30, 90, passes=3)["stage"], "stuck")

    def test_three_failed_rounds_or_no_progress_is_stuck(self):
        self.assertEqual(self.stage(self.one(False, False, 3, "FAIL")), ("stuck", "stuck", 3, "FAIL"))
        stalled = self.one(False, False, 1, "FAIL", age=implloops.STALL_SECONDS + 5)
        self.assertEqual((stalled["stage"], stalled["state"]), ("debug", "stuck"))
        self.assertEqual(self.one(False, False, 1, "PASS", age=implloops.STALL_SECONDS + 5)["state"], "done")  # a PASS is never stuck
        self.assertEqual(self.one(False, False, 3, "FAIL", age=implloops.STALL_SECONDS + 5)["stage"], "stuck")
        self.assertEqual(self.one(True, False, 3, "FAIL", age=implloops.STALL_SECONDS + 5)["state"], "working")  # work in progress is not stalled

    def test_the_demo_has_one_loop_in_every_stage(self):
        snap = demo_snapshot(NOW)
        loops = implloops.build([s for s in snap.sessions], NOW, demo_loop_reads())
        self.assertEqual({item["stage"] for item in loops}, {"implement", "verify", "debug", "done", "stuck"})
        self.assertTrue(any(item["state"] == "waiting" for item in loops))
        for item in loops:
            self.assertEqual(set(item), {"id", "name", "label", "planet", "implementer", "verifier", "stage", "round", "verdict", "state", "updated"})
            self.assertTrue(item["label"].startswith("implementer · "))


class InSnapshot(unittest.TestCase):
    def document(self, sessions, roster=None, reads=None, **kw):
        roster = roster or [Agent("orchestrator", "M", "high", "hub"), Agent("impl-openai", "O", "high", "build"),
                            Agent("impl-claude", "C", "high", "build"), Agent("verifier", "V", "high", "verify")]
        snap = Snapshot(NOW, roster=roster, root=sess("ses_root", "orchestrator", "Main", busy=True, parent=None, created=1), sessions=sessions)
        return snapshot_json.snapshot_document(snap, "live", loop_reads=reads, **kw)

    def test_each_session_is_a_planet_and_the_idle_roster_entry_is_hidden(self):
        doc = self.document([sess("ses_a", "impl-openai", "Limiter core module", busy=True, created=100),
                             sess("ses_b", "impl-openai", "Config wiring", busy=True, created=101),
                             sess("ses_c", "impl-claude", "Idle long ago", updated=NOW - 99999)])
        agents = {a["name"]: a for a in doc["agents"]}
        planets = {name: a for name, a in agents.items() if a.get("role")}
        self.assertEqual(set(planets), {"impl-openai#ses_a", "impl-openai#ses_b"})  # never merged onto one planet
        self.assertEqual(planets["impl-openai#ses_a"]["label"], "implementer · Limiter core module")
        self.assertEqual((planets["impl-openai#ses_a"]["role"], planets["impl-openai#ses_a"]["group"], planets["impl-openai#ses_a"]["busy"],
                          planets["impl-openai#ses_a"]["configured"]), ("impl-openai", "build", 1, False))
        self.assertEqual([s["id"] for s in planets["impl-openai#ses_a"]["sessions"]], ["ses_a"])
        self.assertEqual(planets["impl-openai#ses_a"]["model"], "Model")
        self.assertTrue(agents["impl-openai"]["hidden"] and agents["impl-claude"]["hidden"])  # roster entries stay, undrawn
        self.assertEqual(len(agents["impl-openai"]["sessions"]), 2)
        self.assertNotIn("hidden", agents["verifier"])
        self.assertNotIn("hidden", agents["orchestrator"])
        build = next(g for g in doc["groups"] if g["id"] == "build")["agents"]
        self.assertEqual(build, ["impl-openai", "impl-claude", "impl-openai#ses_a", "impl-openai#ses_b"])
        self.assertEqual({item["planet"] for item in doc["implementer_loops"]}, set(planets))

    def test_a_loop_reaches_the_document_with_its_verdict(self):
        sessions = [sess("ses_a", "impl-openai", "Core", created=100), sess("ses_v", "verifier", "verify: Core", created=200)]
        doc = self.document(sessions, reads={"ses_v": {"passes": 2, "verdict": "PASS"}})
        loop, = doc["implementer_loops"]
        self.assertEqual((loop["name"], loop["stage"], loop["round"], loop["verdict"], loop["state"]), ("Core", "done", 2, "PASS", "done"))
        self.assertEqual((loop["implementer"]["id"], loop["verifier"]["id"], loop["verifier"]["agent"]), ("ses_a", "ses_v", "verifier"))
        self.assertEqual(self.document(sessions)["implementer_loops"][0]["stage"], "verify")  # no read: no verdict
        self.assertEqual(self.document([])["implementer_loops"], [])

    def test_a_planet_works_while_its_verifier_does_and_shows_the_verifiers_activity(self):
        sessions = [sess("ses_a", "impl-openai", "Core", created=100), sess("ses_v", "verifier", "verify: Core", busy=True, created=200)]
        activity = {"ses_v": {"kind": "tool", "tool": "shell", "text": None, "time": 1}}
        doc = self.document(sessions, reads={"ses_v": {"passes": 1, "verdict": None}}, activity=activity)
        planet = next(a for a in doc["agents"] if a.get("role"))
        self.assertEqual((planet["busy"], planet["activity"]["tool"], [s["id"] for s in planet["sessions"]]), (1, "shell", ["ses_a"]))
        idle = next(a for a in self.document(sessions[:1] + [sess("ses_v", "verifier", "verify: Core", created=200)], reads={"ses_v": {"passes": 1, "verdict": "PASS"}})["agents"] if a.get("role"))
        self.assertEqual((idle["busy"], "activity" in idle), (0, False))

    def test_a_disabled_implementer_agent_gets_no_planet(self):
        sessions = [sess("ses_a", "impl-openai", "Core", busy=True), sess("ses_b", "impl-claude", "Other", busy=True)]
        snap = Snapshot(NOW, roster=[Agent("orchestrator", "M", "high", "hub"), Agent("impl-openai", "O", "high", "build"), Agent("impl-claude", "C", "high", "build")],
                        root=sess("ses_root", "orchestrator", "Main", busy=True, parent=None, created=1), sessions=sessions, disabled_agents=["impl-openai"])
        doc = snapshot_json.snapshot_document(snap, "live")
        self.assertEqual([a["name"] for a in doc["agents"] if a.get("role")], ["impl-claude#ses_b"])
        self.assertEqual([item["id"] for item in doc["implementer_loops"]], ["ses_b"])

    def test_a_hub_that_is_an_implementer_is_not_hidden(self):
        snap = Snapshot(NOW, roster=[Agent("impl-hard", "M", "high", "build")], root=sess("ses_root", "impl-hard", "Main", busy=True, parent=None))
        doc = snapshot_json.snapshot_document(snap, "live")
        self.assertNotIn("hidden", {a["name"]: a for a in doc["agents"]}["impl-hard"])

    def test_live_loop_reads_asks_only_for_verifiers_with_an_implementer(self):
        snap = Snapshot(NOW, root=sess("ses_root", "orchestrator", "Main", parent=None),
                        sessions=[sess("ses_a", "impl-openai", "Core"), sess("ses_v", "verifier", "verify: Core"),
                                  sess("ses_w", "verifier", "verify: Stranger"), sess("ses_r", "verifier", "Review")])
        with patch("agentgraph.chatfeed.loop_reads", return_value={}) as read:
            snapshot_json.live_loop_reads(snap, "x.db")
        self.assertEqual(read.call_args.args[0], ["ses_v"])

    def test_reads_cover_the_working_and_the_recent_verifiers_newest_first_so_old_loops_never_cost_a_new_one_its_read(self):
        sessions = []
        for n in range(80):  # eighty old loops (finished long ago), oldest first
            sessions += [sess(f"ses_oi{n:02d}", "impl-openai", f"Old {n}", created=10 + n, updated=NOW - 100000 + n),
                         sess(f"ses_ov{n:02d}", "verifier", f"verify: Old {n}", created=11 + n, updated=NOW - 100000 + n)]
        for n in range(70):  # seventy recent ones
            sessions += [sess(f"ses_ni{n:02d}", "impl-openai", f"New {n}", created=1000 + n, updated=NOW - 600 + n),
                         sess(f"ses_nv{n:02d}", "verifier", f"verify: New {n}", created=1001 + n, updated=NOW - 600 + n)]
        sessions += [sess("ses_wi", "impl-openai", "Busy old", created=5, updated=NOW - 100000), sess("ses_wv", "verifier", "verify: Busy old", created=6, busy=True, updated=NOW - 100000)]
        snap = Snapshot(NOW, root=sess("ses_root", "orchestrator", "Main", parent=None), sessions=sessions)
        with patch("agentgraph.chatfeed.loop_reads", return_value={}) as read:
            snapshot_json.live_loop_reads(snap, "x.db")
        asked = read.call_args.args[0]
        self.assertEqual(asked[0], "ses_wv")  # the working one first
        self.assertEqual(asked[1:], [f"ses_nv{n:02d}" for n in range(69, -1, -1)])  # then the recent, newest first
        self.assertFalse(any(item.startswith("ses_ov") for item in asked))
        self.assertGreater(len(asked), 60)  # (loop_reads itself keeps the first 60: the newest)


class Reads(unittest.TestCase):
    PARTS = False

    def setUp(self):
        self.dir = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.db = Db(self.dir / "opencode.db")
        self.addCleanup(self.db.close)
        if self.PARTS:
            self.db.use_parts()
        self.db.session("ses_root", agent="orchestrator", busy=True)

    def reads(self, *ids):
        return chatfeed.loop_reads(ids, db_path=self.db.path)

    def verifier(self, sid="ses_v", parent="ses_root"):
        self.db.session(sid, parent=parent, agent="verifier")

    def test_passes_are_the_messages_sent_and_the_verdict_the_end_of_the_last_reply(self):
        self.verifier()
        self.db.user("ses_v", "Verify: Core. brief")
        self.db.assistant("ses_v", [tool("shell"), said("Checking.")])
        self.db.assistant("ses_v", [said("2 of 9 failing.\n\nVERDICT: FAIL")])
        self.assertEqual(self.reads("ses_v"), {"ses_v": {"passes": 1, "verdict": "FAIL"}})
        self.db.user("ses_v", "Pass 2: the findings are fixed")
        self.assertEqual(self.reads("ses_v"), {"ses_v": {"passes": 2, "verdict": None}})  # the newest reply is the old pass's
        self.db.assistant("ses_v", [said("All 9 pass.\nVERDICT: PASS"), tool("shell")])
        self.assertEqual(self.reads("ses_v"), {"ses_v": {"passes": 2, "verdict": "PASS"}})

    def test_the_reply_may_end_in_a_bare_word_and_a_reply_without_text_has_no_verdict(self):
        self.verifier()
        self.db.user("ses_v", "brief")
        self.db.assistant("ses_v", [tool("shell")])
        self.assertIsNone(self.reads("ses_v")["ses_v"]["verdict"])
        self.db.assistant("ses_v", [said("The change is correct and complete. PASS")])
        self.assertIsNone(self.reads("ses_v")["ses_v"]["verdict"])  # a word at the end of a sentence is not a verdict
        self.db.assistant("ses_v", [said("The change is correct and complete.\n\nPASS")])
        self.assertEqual(self.reads("ses_v")["ses_v"]["verdict"], "PASS")

    def test_only_the_tail_of_the_reply_is_read_and_nothing_else_of_the_message(self):
        self.verifier()
        self.db.user("ses_v", "brief")
        long = "FAIL " * 300 + "x" * 100 + "\nVERDICT: PASS"
        self.db.assistant("ses_v", [said(long), tool("shell")])
        statements = []
        real = chatfeed._connection

        def spy(*args, **kwargs):
            conn = real(*args, **kwargs)
            conn.set_trace_callback(statements.append)
            return conn

        with patch.object(chatfeed, "_connection", spy):
            self.assertEqual(self.reads("ses_v")["ses_v"], {"passes": 1, "verdict": "PASS"})
        self.assertTrue(statements)
        for sql in statements:
            for banned in ("state.input", "state.content", "native", "metadata", "$.input", "error"):
                self.assertNotIn(banned, sql)
        self.assertTrue(any("substr(json_extract(i.item, '$.text'), -" in sql or "substr(json_extract(i.item, '$.text'), -400" in sql for sql in statements))

    def test_a_row_that_is_not_json_does_not_cost_the_verdict(self):
        self.verifier()
        self.db.user("ses_v", "brief")
        self.db.assistant("ses_v", [said("fine\nVERDICT: PASS")])
        # a damaged assistant message, newer than the good one, and an older one: json_each would raise on either
        for seq in (50, 51):
            self.db.conn.execute("INSERT INTO session_message VALUES (?,?,?,?,?,?,?)", (f"msg_bad_{seq}", "ses_v", "assistant", seq, T0 + seq * 1000, T0 + seq * 1000, "{not json"))
        self.db.conn.commit()
        self.assertEqual(self.reads("ses_v")["ses_v"], {"passes": 1, "verdict": "PASS"})
        self.db.session("ses_w", agent="verifier")
        self.db.conn.execute("INSERT INTO session_message VALUES (?,?,?,?,?,?,?)", ("msg_bad_w", "ses_w", "assistant", 1, T0, T0, "[1,"))
        self.db.conn.commit()
        self.assertEqual(self.reads("ses_w", "ses_v")["ses_v"]["verdict"], "PASS")  # another verifier's bad row costs nothing
        self.assertIsNone(self.reads("ses_w")["ses_w"]["verdict"])

    def test_bad_ids_and_missing_databases_give_nothing(self):
        self.assertEqual(self.reads("bad id", "../x"), {})
        self.assertEqual(chatfeed.loop_reads(["ses_v"], db_path=self.dir / "none.db"), {})
        self.assertEqual(self.reads(), {})

    def test_a_snapshot_built_on_the_database_has_a_done_loop(self):
        self.db.session("ses_i", parent="ses_root", agent="impl-openai")
        self.db.conn.execute("UPDATE session_v2 SET title = 'Core' WHERE id = 'ses_i'")
        self.verifier()
        self.db.conn.execute("UPDATE session_v2 SET title = 'verify: Core', time_created = time_created + 50 WHERE id = 'ses_v'")
        self.db.user("ses_v", "brief")
        self.db.assistant("ses_v", [said("fine\nVERDICT: PASS")])
        self.db.conn.commit()
        from agentgraph import sources
        root, sessions, _ = sources.load_sessions(self.db.path, "ses_root")
        snap = Snapshot(T0 / 1000 + 100, root=root, sessions=sessions)
        reads = snapshot_json.live_loop_reads(snap, self.db.path)
        doc = snapshot_json.snapshot_document(snap, "live", loop_reads=reads)
        loop, = doc["implementer_loops"]
        self.assertEqual((loop["name"], loop["stage"], loop["verdict"]), ("Core", "done", "PASS"))


class ReadsParts(Reads):
    PARTS = True


class First(unittest.TestCase):
    PARTS = False

    def setUp(self):
        self.dir = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.db = Db(self.dir / "opencode.db")
        self.addCleanup(self.db.close)
        if self.PARTS:
            self.db.use_parts()
        self.db.session("ses_a", agent="impl-openai")

    def first(self, sid="ses_a"):
        return chatfeed.read_first(sid, db_path=self.db.path)

    def test_the_first_user_message_only(self):
        self.db.user("ses_a", "Goal: build it.\nScope: src/.")
        self.db.assistant("ses_a", [said("on it")])
        self.db.user("ses_a", "second message, a debug round")
        feed = self.first()
        self.assertEqual([(i["kind"], i["text"], i["cut"]) for i in feed["items"]], [("user", "Goal: build it.\nScope: src/.", False)])
        self.assertTrue(feed["first"] and feed["agent"] == "impl-openai" and not feed["busy"])
        self.assertIsNone(feed["warning"])
        self.assertNotIn("second message", json.dumps(feed))
        self.assertNotIn(MARKER, json.dumps(feed))

    def test_capped_at_4000_characters_masked_and_plain(self):
        self.db.user("ses_a", "token=abcdefghijklmnop1234 \x1b[31mred\x1b[0m " + "x" * 5000)
        item, = self.first()["items"]
        self.assertTrue(3900 < len(item["text"]) <= chatfeed.FIRST_CAP)  # cut in SQL, then the token is masked
        self.assertTrue(item["cut"])
        self.assertNotIn("abcdefghijklmnop1234", item["text"])
        self.assertNotIn("\x1b", item["text"])
        self.assertTrue(self.first()["truncated"])

    def test_a_synthetic_note_is_not_the_brief_and_a_session_without_messages_has_no_item(self):
        self.db.message("ses_a", "synthetic", {"text": MARKER})
        self.assertEqual(self.first()["items"], [])
        self.db.user("ses_a", "the brief")
        self.assertEqual(self.first()["items"][0]["text"], "the brief")
        self.assertEqual(self.first("ses_missing")["warning"], "chat: session not found")
        self.assertEqual(self.first("bad id")["items"], [])
        self.assertEqual(chatfeed.read_first("ses_a", db_path=self.dir / "none.db")["items"], [])

    def test_the_command(self):
        self.db.user("ses_a", "the brief")
        out = io.StringIO()
        with redirect_stdout(out):
            self.assertEqual(chatfeed.main(["--session", "ses_a", "--first", "--json", "--db", str(self.db.path)]), 0)
        feed = json.loads(out.getvalue())
        self.assertEqual((feed["first"], [i["text"] for i in feed["items"]]), (True, ["the brief"]))
        out = io.StringIO()
        with redirect_stdout(out):
            self.assertEqual(chatfeed.main(["--demo", "--session", "ses_g", "--first", "--json"]), 0)
        demo = json.loads(out.getvalue())
        self.assertEqual(len(demo["items"]), 1)
        self.assertTrue(demo["items"][0]["text"].startswith("Goal: apply the limiter"))

    def test_the_demo_loops_have_briefs_and_the_sun_its_first_prompt(self):
        for sid in ("ses_root", "ses_d", "ses_vd", "ses_k"):
            with self.subTest(sid=sid):
                feed = chatfeed.demo_feed(sid, first=True)
                self.assertEqual([i["kind"] for i in feed["items"]], ["user"])
        self.assertIsNone(chatfeed.demo_feed("ses_nope", first=True))


class FirstParts(First):
    PARTS = True


class Route(unittest.TestCase):
    def setUp(self):
        self.dir = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.db = Db(self.dir / "opencode.db")
        self.addCleanup(self.db.close)
        d = self.db
        d.session("ses_root", agent="orchestrator", busy=True, updated=100)
        d.session("ses_work", parent="ses_root", agent="impl-openai", busy=True, updated=90)
        d.session("ses_other", agent="orchestrator", busy=True, updated=10)
        d.user("ses_root", "the user's prompt")
        d.user("ses_work", "BRIEF of the implementer")
        d.user("ses_work", "a later debug message")
        d.user("ses_other", "not in this tree")
        for folder in ("graphs", "structure", "agents", "skills", "ledger", "commands"):
            (self.dir / folder).mkdir()
        (self.dir / "preset.json").write_text(json.dumps({"preset": "p", "presets": {"p": {
            "orchestrator": {"model": "anthropic/claude-x"}, "impl-openai": {"model": "openai/gpt-x"}}}}), encoding="utf-8")
        self.httpd = server.make_server(
            0, graph_dir=self.dir / "graphs", cwd=self.dir, session="ses_root", web_dir=self.dir,
            structure_dir=self.dir / "structure", skills_config=self.dir / "preset.json",
            skills_map=self.dir / "SKILLS.md", skills_backups=self.dir / "backups", skills_profiles=self.dir / "profiles.md",
            agents_dir=self.dir / "agents", skills_dir=self.dir / "skills", opencode_dir=self.dir,
            ledger_root=self.dir / "ledger", commands_dir=self.dir / "commands", sessions_db=self.db.path)
        thread = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 2)
        self.addCleanup(self.httpd.server_close)
        self.addCleanup(self.httpd.shutdown)

    def get(self, path):
        conn = http.client.HTTPConnection("127.0.0.1", self.httpd.server_port, timeout=20)
        try:
            conn.request("GET", path)
            reply = conn.getresponse()
            return reply.status, reply.read()
        finally:
            conn.close()

    def test_first_serves_the_brief_of_a_session_of_the_tree_only(self):
        for sid, text in (("ses_work", "BRIEF of the implementer"), ("ses_root", "the user's prompt")):
            status, body = self.get(f"/api/chat?session={sid}&first=1")
            self.assertEqual(status, 200, body[:200])
            feed = json.loads(body)
            self.assertEqual([i["text"] for i in feed["items"]], [text])
            self.assertTrue(feed["first"])
        status, body = self.get("/api/chat?session=ses_other&first=1")  # the same rule as the chat's
        self.assertEqual(status, 404)
        self.assertNotIn(b"not in this tree", body)
        feed = json.loads(self.get("/api/chat?session=ses_work")[1])  # without it: the chat as before
        self.assertEqual(len(feed["items"]), 2)
        self.assertNotIn("first", feed)

    def test_the_sessions_of_a_shown_loop_are_readable_even_when_listed_under_no_agent(self):
        d = self.db
        d.conn.execute("UPDATE session_v2 SET title = 'Core' WHERE id = 'ses_work'")
        d.session("ses_vv", parent="ses_root", agent="verifier", updated=95)  # idle; the preset has no verifier, so no agent lists it
        d.conn.execute("UPDATE session_v2 SET title = 'verify: Core' WHERE id = 'ses_vv'")
        d.user("ses_vv", "Verify: Core. brief")
        doc = json.loads(self.get("/api/snapshot")[1])
        self.assertEqual(doc["implementer_loops"][0]["verifier"]["id"], "ses_vv")
        self.assertFalse(any(s["id"] == "ses_vv" for a in doc["agents"] for s in a["sessions"]))
        status, body = self.get("/api/chat?session=ses_vv&first=1")
        self.assertEqual(status, 200, body[:200])
        self.assertEqual(json.loads(body)["items"][0]["text"], "Verify: Core. brief")
        self.assertEqual(self.get("/api/chat?session=ses_vv")[0], 200)
        self.assertEqual(self.get("/api/chat?session=ses_other&first=1")[0], 404)  # the tree rule still holds

    def test_the_side_chats_first_message_is_cut_before_its_brief(self):
        from agentgraph import sidechat
        self.db.session("ses_side", agent="side-chat")
        self.db.user("ses_side", "Why is n6 stuck?" + sidechat.SEPARATOR + "BRIEF-TEXT-never-shown")
        with patch("agentgraph.sidechat.side_session", return_value="ses_side"):
            status, body = self.get("/api/chat?session=ses_side&first=1")
        self.assertEqual(status, 200, body[:200])
        feed = json.loads(body)
        self.assertEqual([i["text"] for i in feed["items"]], ["Why is n6 stuck?"])
        self.assertNotIn(b"BRIEF-TEXT", body)
        with patch("agentgraph.sidechat.side_session", return_value="ses_side"):
            self.assertEqual(self.get("/api/chat?session=ses_work&first=1")[0], 200)

    def test_the_snapshot_poll_never_reads_a_first_message(self):
        with patch("agentgraph.chatfeed.read_first") as first, patch("agentgraph.chatfeed.read_chat") as chat:
            for _ in range(3):
                self.assertEqual(self.get("/api/snapshot")[0], 200)
            self.assertEqual(self.get("/api/snapshot?demo=1")[0], 200)
        first.assert_not_called()
        chat.assert_not_called()

    def test_bad_first_values_are_400(self):
        for query in ("first=2", "first=", "first=1&first=1", "first=yes"):
            with self.subTest(query=query):
                self.assertEqual(self.get("/api/chat?session=ses_work&" + query)[0], 400)

    def test_the_snapshot_route_lists_the_planet_and_the_planets_session_is_readable(self):
        doc = json.loads(self.get("/api/snapshot")[1])
        planets = [a for a in doc["agents"] if a.get("role")]
        self.assertEqual([p["name"] for p in planets], ["impl-openai#ses_work"])
        self.assertEqual(doc["implementer_loops"][0]["id"], "ses_work")
        self.assertEqual(self.get("/api/chat?session=ses_work&first=1")[0], 200)


if __name__ == "__main__":
    unittest.main()
