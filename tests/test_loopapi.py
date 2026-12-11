"""The page API of a saved loop (agentgraph.loopapi): listing, run detail, save/remove with `rev`, start, cancel, on temp folders and
the scripted executor. No test starts OpenCode; runs are started with `wait` semantics through the controller or written by hand."""
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from tests.detached import reap_controllers, reap_detached
from agentgraph import loopapi, looprun
from tests.shellskip import CHECK_SECOND, FALSE, TRUE
from tests.test_looprun3 import LockHolder

GOOD = {"check": {"command": TRUE}, "limits": {"attempts": 3}}


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        reap_detached(self)
        reap_controllers(self)  # a controller the API started is still running when the test ends, or just ending: the folder is not removed under it
        self.structure = self.tmp / "structure"
        (self.structure / "30-build").mkdir(parents=True)
        (self.structure / "30-build" / "worker.md").write_text("Does the work.\n")
        (self.structure / "30-build" / "reviewer.md").write_text("Reviews.\n")
        (self.structure / "flows").mkdir()
        (self.structure / "flows" / "self.md").write_text("path: worker -> worker\n\nCheck its own work.\n")
        (self.structure / "flows" / "pair.md").write_text("path: worker -> reviewer -> worker\n\nA longer path.\n")
        self.project = self.tmp / "project"
        self.project.mkdir()

    def entry(self, flow="self"):
        return next(item for item in loopapi.listing(self.structure, self.project, None)["loops"] if item["flow"] == flow)

    def finished(self, **kw):
        looprun.save_settings(self.structure, "self", {"version": 1, "flow": "self", "limits": {"attempts": 5},
                                                       "check": {"command": CHECK_SECOND, "timeout": 20}})
        run = looprun.start(self.project, "self", structure=self.structure, goal="Make it pass.", wait=True,
                            executor=looprun.ScriptedExecutor([{}, {}]), **kw)
        return run


class ListingTests(Base):
    def test_shape_of_a_self_loop_a_longer_flow_and_nothing_saved(self):
        doc = loopapi.listing(self.structure, self.project, None)
        self.assertEqual(set(doc), {"project", "scratch", "loops", "orphans", "runs"})
        self.assertEqual((doc["project"], doc["scratch"], doc["orphans"], doc["runs"]), (str(self.project), False, [], []))
        self.assertEqual([item["flow"] for item in doc["loops"]], ["pair", "self"])  # the order of the structure's flows
        pair, own = doc["loops"]
        self.assertEqual(set(own), {"flow", "name", "path", "agent", "runnable", "reason", "settings", "problem", "rev", "versions"})  # release 3: the kept earlier versions
        self.assertEqual((own["path"], own["agent"], own["runnable"], own["reason"], own["settings"], own["problem"], own["rev"]),
                         (["worker", "worker"], "worker", True, "", None, "", ""))
        self.assertEqual((pair["runnable"], pair["reason"], pair["settings"], pair["agent"]), (True, "", None, "worker"))  # release 2: a path that loops back runs
        (self.structure / "flows" / "open.md").write_text("path: worker -> reviewer\n\nNever returns to the worker.\n")
        open_flow = self.entry("open")
        self.assertEqual((open_flow["runnable"], open_flow["reason"]), (False, looprun.LOOP_BACK))

    def test_settings_rev_orphan_and_a_broken_file(self):
        looprun.save_settings(self.structure, "self", {"version": 1, "flow": "self", **GOOD})
        looprun.save_settings(self.structure, "old-flow", {"version": 1, "flow": "old-flow", **GOOD})
        looprun.settings_path(self.structure, "pair").write_text("{not json")
        doc = loopapi.listing(self.structure, self.project, "/scratch")
        self.assertTrue(doc["scratch"])
        self.assertEqual(doc["orphans"], ["old-flow"])
        pair, own = doc["loops"]
        raw = looprun.settings_path(self.structure, "self").read_bytes()
        self.assertEqual(own["rev"], hashlib.sha256(raw).hexdigest())
        self.assertEqual(own["settings"], looprun.load_settings(self.structure, "self"))
        self.assertEqual((own["settings"]["check"]["timeout"], own["settings"]["check"]["inconclusive_codes"]), (300, [75]))
        self.assertEqual(own["problem"], "")
        self.assertIsNone(pair["settings"])
        self.assertIn("not valid JSON", pair["problem"])
        self.assertEqual(pair["rev"], hashlib.sha256(b"{not json").hexdigest())

    def test_a_pair_runs_and_its_summary_says_who_passed_it(self):
        looprun.save_settings(self.structure, "pair", {"version": 1, "flow": "pair", "limits": {"attempts": 2}})
        script = {"worker": [{"text": "done"}], "reviewer": [{"text": "Looks right.\nVERDICT: PASS"}]}
        run = looprun.start(self.project, "pair", structure=self.structure, goal="g", wait=True, executor=looprun.ScriptedExecutor(script))
        row, = loopapi.listing(self.structure, self.project, None)["runs"]
        self.assertEqual((row["run"], row["status"], row["passed_by"], row["waiting"]), (run, "passed", "judges", None))

    def test_runs_are_listed_newest_first_with_the_shown_status(self):
        run = self.finished()
        doc = loopapi.listing(self.structure, self.project, None)
        row, = doc["runs"]
        self.assertEqual((row["run"], row["flow"], row["status"], row["live"], row["attempts"], row["limit"]), (run, "self", "passed", False, 2, 5))
        self.assertEqual(row["last_check"], {"outcome": "pass", "exit": 0})
        self.assertEqual((row["check"], row["goal"], row["reason"]), (CHECK_SECOND, "Make it pass.", "the check exited 0"))
        self.assertIsNone(row["cost"])  # unknown is never 0
        self.assertEqual((row["passed_by"], row["waiting"]), ("check", None))
        json.dumps(doc, allow_nan=False)
        folder = looprun.run_dir(self.project, run)  # a run that says running with no controller is shown interrupted
        state = looprun.read_run(folder)
        (folder / "run.json").write_text(json.dumps({**state, "status": "running"}))
        self.assertEqual(loopapi.listing(self.structure, self.project, None)["runs"][0]["status"], "interrupted")

    def test_no_structure_folder_lists_nothing(self):
        doc = loopapi.listing(self.tmp / "nowhere", self.project, None)
        self.assertEqual((doc["loops"], doc["orphans"], doc["runs"]), ([], [], []))


class RunDetailTests(Base):
    def test_two_attempts_with_message_and_check_output(self):
        run = self.finished()
        doc = loopapi.run_detail(self.project, run)
        self.assertEqual((doc["run"]["status"], doc["run"]["live"], doc["run"]["run"]), ("passed", False, run))
        first, second = doc["attempts"]
        self.assertEqual((first["n"], second["n"]), (1, 2))
        self.assertIn("check call 1", first["check_output"])
        self.assertIn("check call 2", second["check_output"])
        self.assertIn("Make it pass.", first["message"])
        self.assertIn("check call 1", second["message"])  # what the agent was sent after the failed check
        self.assertFalse(first["check_output_truncated"])
        self.assertEqual(set(doc["definition"]), {"settings", "path", "steps", "steps_sha256", "goal", "workdir", "created"})
        self.assertEqual(doc["definition"]["path"], ["worker", "worker"])
        self.assertEqual([a["check"]["outcome"] for a in doc["run"]["attempts"]], ["fail", "pass"])

    def test_check_output_is_the_last_twenty_thousand_characters(self):
        run = self.finished()
        out = looprun.run_dir(self.project, run) / "attempt-1" / "check.out"
        out.write_text("x" * 5000 + "y" * loopapi.OUTPUT_CHARS, encoding="utf-8")
        first = loopapi.run_detail(self.project, run)["attempts"][0]
        self.assertEqual(first["check_output"], "y" * loopapi.OUTPUT_CHARS)
        self.assertTrue(first["check_output_truncated"])

    def test_a_bad_id_is_400_an_unknown_run_404_and_nothing_escapes(self):
        for bad in ("../x", "..", "", "20261121-043755-90AZ", "20261121-043755-90a7/..", None, 7):
            with self.subTest(bad=bad), self.assertRaises(loopapi.ApiError) as caught:
                loopapi.run_detail(self.project, bad)
            self.assertEqual(caught.exception.status, 400)
        with self.assertRaises(loopapi.ApiError) as caught:
            loopapi.run_detail(self.project, "20261121-043755-90a7")
        self.assertEqual(caught.exception.status, 404)
        run = self.finished()
        (looprun.run_dir(self.project, run) / "run.json").write_text("{nope")
        with self.assertRaises(loopapi.ApiError) as caught:
            loopapi.run_detail(self.project, run)
        self.assertEqual(caught.exception.status, 404)


class SaveRemoveTests(Base):
    def save(self, settings=None, rev="", flow="self"):
        return loopapi.save(self.structure, flow, GOOD if settings is None else settings, rev)

    def refused(self, call, status):
        with self.assertRaises(loopapi.ApiError) as caught:
            call()
        self.assertEqual(caught.exception.status, status)
        return caught.exception

    def test_round_trip_with_before(self):
        first = self.save()
        self.assertEqual((first["before"], first["settings"]["flow"], first["settings"]["version"]), (None, "self", 1))
        self.assertEqual(first["rev"], self.entry()["rev"])
        self.assertEqual(looprun.load_settings(self.structure, "self"), first["settings"])
        second = self.save({**GOOD, "goal": "Do it.", "limits": {"attempts": 4}}, first["rev"])
        self.assertEqual(second["before"], first["settings"])  # what Undo saves back
        self.assertNotEqual(second["rev"], first["rev"])
        undone = self.save(second["before"], second["rev"])
        self.assertEqual(undone["settings"], first["settings"])
        self.assertEqual(undone["rev"], first["rev"])  # the same bytes as before the edit

    def test_a_stale_rev_is_409_with_the_current_rev_and_changes_nothing(self):
        first = self.save()
        error = self.refused(lambda: self.save({**GOOD, "goal": "other"}, ""), 409)
        self.assertEqual(error.body()["rev"], first["rev"])
        self.refused(lambda: self.save({**GOOD, "goal": "other"}, "0" * 64), 409)
        self.assertEqual(looprun.load_settings(self.structure, "self"), first["settings"])
        self.refused(lambda: loopapi.remove(self.structure, "self", "0" * 64), 409)
        self.assertIsNotNone(looprun.load_settings(self.structure, "self"))

    def test_the_controllers_message_comes_back_as_400(self):
        message = None
        try:
            looprun.validate({"version": 1, "flow": "self", **GOOD, "extra": 1}, looprun.settings_path(self.structure, "self"))
        except looprun.LoopError as exc:
            message = str(exc)
        error = self.refused(lambda: self.save({**GOOD, "extra": 1}), 400)
        self.assertEqual(error.message, message)
        self.assertIn("unknown key 'extra'", error.message)
        self.assertIn("limits.attempts is required", self.refused(lambda: self.save({"check": {"command": TRUE}}), 400).message)
        self.assertIn("unknown key", self.refused(lambda: self.save({"limits": {"attempts": 2, "x": 1}}), 400).message)
        self.refused(lambda: self.save({**GOOD, "flow": "pair"}), 400)  # settings for another flow
        self.refused(lambda: self.save([1]), 400)
        self.refused(lambda: self.save(rev=None), 400)
        self.assertIsNone(looprun.load_settings(self.structure, "self"))

    def test_only_a_flow_that_loops_back_can_be_saved(self):
        (self.structure / "flows" / "open.md").write_text("path: worker -> reviewer\n\nNever returns to the worker.\n")
        self.assertEqual(self.refused(lambda: self.save(flow="open"), 400).message, looprun.LOOP_BACK)
        self.assertIn("not on this path", self.refused(lambda: self.save({**GOOD, "steps": {"reviewer": {"on": {"fail": "hard"}}}}, flow="pair"), 400).message)
        self.assertIn("no flow", self.refused(lambda: self.save(flow="ghost"), 400).message)
        self.refused(lambda: self.save(flow="../x"), 400)
        self.refused(lambda: self.save(flow=3), 400)
        self.assertFalse((self.structure / ".loops").exists())

    def test_remove_with_rev_returns_before_and_an_orphan_can_be_removed(self):
        first = self.save()
        gone = loopapi.remove(self.structure, "self", first["rev"])
        self.assertEqual(gone["before"], first["settings"])
        self.assertIsNone(looprun.load_settings(self.structure, "self"))
        self.assertIn("no loop is saved", self.refused(lambda: loopapi.remove(self.structure, "self", ""), 400).message)
        restored = self.save(gone["before"], "")  # Undo of a remove
        self.assertEqual(restored["rev"], first["rev"])
        looprun.save_settings(self.structure, "old-flow", {"version": 1, "flow": "old-flow", **GOOD})
        rev = loopapi.rev_of(looprun.settings_path(self.structure, "old-flow").read_bytes())
        loopapi.remove(self.structure, "old-flow", rev)
        self.assertEqual(loopapi.listing(self.structure, self.project, None)["orphans"], [])

    def test_a_broken_file_can_be_replaced_with_its_rev(self):
        path = looprun.settings_path(self.structure, "self")
        path.parent.mkdir()
        path.write_text("{broken")
        entry = self.entry()
        self.refused(lambda: self.save(rev=""), 409)
        saved = self.save(rev=entry["rev"])
        self.assertIsNone(saved["before"])
        self.assertEqual(self.entry()["problem"], "")


class StartCancelTests(Base):
    def start(self, flow="self", goal=None, workdir=None, **kw):
        return loopapi.start(self.structure, self.project, flow, goal, workdir, executor_spec={"kind": "scripted", "attempts": [{}] * 5}, **kw)

    def refused(self, call, status):
        with self.assertRaises(loopapi.ApiError) as caught:
            call()
        self.assertEqual(caught.exception.status, status)
        return caught.exception

    def test_no_check_is_a_run_with_status_invalid_and_no_attempt(self):
        looprun.save_settings(self.structure, "self", {"version": 1, "flow": "self", "limits": {"attempts": 3}})
        answer = self.start(goal="Do it.")
        self.assertEqual((answer["status"], answer["reason"]), ("invalid", "the loop has no check command: a loop without a check never passes"))
        doc = loopapi.run_detail(self.project, answer["run"])
        self.assertEqual((doc["run"]["status"], doc["run"]["attempts"], doc["attempts"]), ("invalid", [], []))

    def test_refusals_before_any_run_folder(self):
        self.refused(lambda: self.start(), 400)  # nothing saved
        looprun.save_settings(self.structure, "self", {"version": 1, "flow": "self", **GOOD})
        self.refused(lambda: self.start(flow="pair"), 400)
        self.refused(lambda: self.start(flow="ghost"), 400)
        self.refused(lambda: self.start(goal=4), 400)
        self.refused(lambda: self.start(goal="g", workdir="relative/folder"), 400)
        self.assertIn("does not exist", self.refused(lambda: self.start(goal="g", workdir=str(self.tmp / "missing")), 400).message)
        self.assertFalse((self.project / ".opencode").exists())

    def test_cancel_refuses_bad_unknown_and_finished_runs(self):
        run = self.finished()
        self.refused(lambda: loopapi.cancel(self.project, "../x"), 400)
        self.refused(lambda: loopapi.cancel(self.project, "20261121-043755-90a7"), 404)
        self.assertIn("already passed", self.refused(lambda: loopapi.cancel(self.project, run), 409).message)
        self.assertFalse((looprun.run_dir(self.project, run) / "cancel").exists())

    def test_cancel_of_a_held_running_run_writes_the_request(self):
        run = self.finished()
        folder = looprun.run_dir(self.project, run)
        state = looprun.read_run(folder)
        (folder / "run.json").write_text(json.dumps({**state, "status": "running"}))
        from unittest.mock import patch
        with patch.object(looprun, "_held", return_value=True):
            self.assertEqual(loopapi.cancel(self.project, run), {"run": run})
        self.assertTrue((folder / "cancel").is_file())
        (folder / "cancel").unlink()
        # release 3 (R4): no controller holds it, so it is cancelled directly instead of refused as interrupted
        self.assertEqual(loopapi.cancel(self.project, run), {"run": run, "result": "cancelled"})
        self.assertEqual(looprun.read_run(folder)["status"], "cancelled")


class Kill(BaseException):
    """A controller that dies on the spot (not an Exception): the record is left as a SIGKILL would leave it."""


class Release3Tests(Base):
    def refused(self, call, status):
        with self.assertRaises(loopapi.ApiError) as caught:
            call()
        self.assertEqual(caught.exception.status, status)
        return caught.exception

    def until_final(self, run, seconds=30, over=(*looprun.FINAL, "paused")):
        """Wait until the run's record says it is over (or paused) and its controller has let go of the lock. The controller writes the last
        record first and releases the lock when its process ends, a moment later (longer on a loaded machine): a resume sent in between is
        refused, rightly, as "a controller holds its lock"."""
        folder = looprun.run_dir(self.project, run)
        end = time.monotonic() + seconds
        while time.monotonic() < end and looprun.read_run(folder)["status"] not in over:
            time.sleep(0.05)
        while time.monotonic() < end and looprun._held(folder):
            time.sleep(0.05)

    def interrupted(self):
        """A run whose controller was killed in the middle of its second turn, with the executor spec the API would resume it with."""
        looprun.save_settings(self.structure, "self", {"version": 1, "flow": "self", "limits": {"attempts": 5}, "check": {"command": CHECK_SECOND, "timeout": 20}})
        def hook(count, call):
            if count == 2:
                raise Kill()
        before = set(looprun.list_runs(self.project))
        with self.assertRaises(Kill):
            looprun.start(self.project, "self", structure=self.structure, goal="Make it pass.", wait=True,
                          executor=looprun.ScriptedExecutor([{}, {}], hook=hook, reconcile=self.tmp / "none.json"))
        run, = set(looprun.list_runs(self.project)) - before
        return run

    def test_a_listed_run_carries_trial_settings_sha256_passed_by_and_waiting(self):
        run = self.finished()
        row = next(r for r in loopapi.listing(self.structure, self.project, None)["runs"] if r["run"] == run)
        self.assertEqual((row["trial"], row["passed_by"], row["waiting"]), (False, "check", None))
        self.assertEqual(row["settings_sha256"], looprun.read_run(looprun.run_dir(self.project, run))["settings_sha256"])
        self.assertEqual(len(row["settings_sha256"]), 64)

    def test_versions_are_listed_per_loop_newest_first(self):
        self.assertEqual(self.entry()["versions"], [])
        for check in ("true", "false", "echo 3"):
            looprun.save_settings(self.structure, "self", {"version": 1, "flow": "self", "limits": {"attempts": 2}, "check": {"command": check}})
        versions = self.entry()["versions"]
        self.assertEqual(len(versions), 2)
        self.assertGreaterEqual(versions[0]["version"], versions[1]["version"])
        self.assertEqual(set(versions[0]), {"version", "time", "sha256", "changed"})  # v8b round 2: `changed` is additive

    def save_loop(self, **settings):
        looprun.save_settings(self.structure, "self", {"version": 1, "flow": "self", "limits": {"attempts": 2}, "check": {"command": TRUE}, **settings})

    def test_v8b2_6_each_version_lists_the_setting_paths_that_differ_from_the_loop_saved_now_sorted_and_without_values(self):
        self.save_loop(goal="First goal.", check={"command": TRUE, "timeout": 60}, limits={"attempts": 2, "cost": 5})
        self.save_loop(goal="Second goal.", check={"command": FALSE, "timeout": 60}, limits={"attempts": 4}, artifacts=["out.txt"])
        self.save_loop(goal="Second goal.", check={"command": FALSE, "timeout": 90}, limits={"attempts": 4}, artifacts=["out.txt", "b.txt"], approval="before_pass")
        versions = self.entry()["versions"]
        self.assertEqual(len(versions), 2)
        newest, oldest = versions
        self.assertEqual(newest["changed"], ["approval", "artifacts", "check.timeout"])
        self.assertEqual(oldest["changed"], ["approval", "artifacts", "check.command", "check.timeout", "goal", "limits.attempts", "limits.cost"])
        for row in versions:
            self.assertEqual(row["changed"], sorted(row["changed"]))
            self.assertTrue(all(isinstance(path, str) for path in row["changed"]))
        self.assertNotIn("Second goal.", json.dumps(versions))  # paths only, no values

    def test_v8b2_6_a_version_equal_to_the_saved_loop_changed_nothing_and_a_missing_section_lists_its_leaves(self):
        self.save_loop(goal="Same.", steps={"worker": {"session": "fresh"}})
        self.save_loop(goal="Same.", steps={"worker": {"session": "fresh"}})
        self.assertEqual(self.entry()["versions"][0]["changed"], [])
        self.save_loop(goal="Same.", steps={"worker": {"session": "reuse", "retries": 1}})
        changed = self.entry()["versions"][0]["changed"]
        self.assertIn("steps.worker.session", changed)
        self.assertEqual(changed, sorted(changed))
        self.assertNotIn("goal", changed)
        self.save_loop(goal="Same.")  # the steps section is gone from the saved loop: its leaves are listed from the version
        self.assertIn("steps.worker.session", self.entry()["versions"][0]["changed"])

    def test_v8b2_6_a_removed_loop_lists_every_setting_of_its_versions_and_an_unreadable_version_is_listed_without_changes_broken(self):
        self.save_loop(goal="One.")
        self.save_loop(goal="Two.")
        loopapi.remove(self.structure, "self", loopapi.rev_of(looprun.settings_path(self.structure, "self").read_bytes()))
        rows = self.entry()["versions"]
        self.assertTrue(rows and all("goal" in row["changed"] and "check.command" in row["changed"] for row in rows))
        history = looprun._history(looprun.settings_path(self.structure, "self"))
        (history / "20000101T000000.000000Z-00000000.json").write_text("{not json")
        rows = self.entry()["versions"]
        self.assertTrue(all(isinstance(row["changed"], list) for row in rows))

    def test_the_page_save_and_remove_keep_history_and_restore_needs_the_current_rev(self):
        first = loopapi.save(self.structure, "self", {"version": 1, "flow": "self", **GOOD}, "")
        second = loopapi.save(self.structure, "self", {"version": 1, "flow": "self", "check": {"command": FALSE}, "limits": {"attempts": 2}}, first["rev"])
        version = self.entry()["versions"][0]["version"]
        self.refused(lambda: loopapi.restore(self.structure, "self", version, first["rev"]), 409)  # a stale rev
        self.refused(lambda: loopapi.restore(self.structure, "self", "../../x", second["rev"]), 400)
        self.refused(lambda: loopapi.restore(self.structure, "self", "20000101T000000.000000Z-00000000", second["rev"]), 400)
        self.refused(lambda: loopapi.restore(self.structure, "self", 7, second["rev"]), 400)
        done = loopapi.restore(self.structure, "self", version, second["rev"])
        self.assertEqual((done["rev"], done["before"]["check"]["command"], done["settings"]["check"]["command"]), (first["rev"], FALSE, TRUE))
        removed = loopapi.remove(self.structure, "self", done["rev"])
        self.assertEqual(len(self.entry()["versions"]), 3)  # the first save wrote none; the replacement, the restore and the removal each kept one
        self.assertEqual(removed["before"]["check"]["command"], TRUE)

    def test_a_trial_run_pins_the_given_settings_and_leaves_the_saved_loop(self):
        looprun.save_settings(self.structure, "self", {"version": 1, "flow": "self", **GOOD})
        saved = looprun.settings_path(self.structure, "self").read_bytes()
        answer = loopapi.start(self.structure, self.project, "self", "Try it.", None, executor_spec={"kind": "scripted", "attempts": [{}] * 3},
                               settings={"check": {"command": TRUE}, "limits": {"attempts": 1}})
        self.until_final(answer["run"])
        row = loopapi.listing(self.structure, self.project, None)["runs"][0]
        self.assertEqual((row["run"], row["trial"], row["status"], row["limit"]), (answer["run"], True, "passed", 1))
        self.assertEqual(looprun.settings_path(self.structure, "self").read_bytes(), saved)
        self.refused(lambda: loopapi.start(self.structure, self.project, "self", "g", None, settings={"check": {"command": TRUE}, "x": 1}), 400)
        self.refused(lambda: loopapi.start(self.structure, self.project, "self", "g", None, settings=[1]), 400)
        self.assertEqual(len(looprun.list_runs(self.project)), 1)

    def test_pause_resume_answer_refuse_with_the_right_status(self):
        run = self.finished()
        for call in (lambda r: loopapi.pause(self.project, r), lambda r: loopapi.resume(self.project, r), lambda r: loopapi.answer_run(self.project, r, "approve")):
            self.refused(lambda: call("20261121-043755-90a7"), 404)
            self.refused(lambda: call("../x"), 400)
            self.assertIn("passed", self.refused(lambda: call(run), 409).message)
        self.refused(lambda: loopapi.resume(self.project, run, "maybe"), 400)
        self.refused(lambda: loopapi.answer_run(self.project, run, "maybe"), 400)

    def test_resume_of_an_interrupted_run_goes_on_and_pause_of_it_is_409(self):
        run = self.interrupted()
        self.assertEqual(looprun.shown_status(looprun.run_dir(self.project, run), looprun.read_run(looprun.run_dir(self.project, run))), "interrupted")
        self.assertIn("interrupted", self.refused(lambda: loopapi.pause(self.project, run), 409).message)
        self.assertEqual(loopapi.resume(self.project, run), {"run": run, "status": "running"})
        self.until_final(run)
        record = looprun.read_run(looprun.run_dir(self.project, run))
        self.assertEqual(record["status"], "paused")  # the scripted reconcile has no file: it cannot tell, so it sends nothing and waits for the person
        self.assertIn("nothing was sent", record["reason"])
        self.refused(lambda: loopapi.resume(self.project, run, "maybe"), 400)
        self.assertEqual(loopapi.resume(self.project, run, "redo"), {"run": run, "status": "running"})
        self.until_final(run, over=looprun.FINAL)  # the record still says `paused` until the new controller has begun
        self.assertEqual(looprun.read_run(looprun.run_dir(self.project, run))["status"], "passed")

    def test_cancel_of_an_interrupted_run_marks_it_cancelled(self):
        run = self.interrupted()
        self.assertEqual(loopapi.cancel(self.project, run), {"run": run, "result": "cancelled"})
        self.refused(lambda: loopapi.cancel(self.project, run), 409)

    def test_the_run_detail_has_per_step_message_reply_and_findings_texts_capped(self):
        run = self.finished()
        folder = looprun.run_dir(self.project, run)
        entry = looprun.read_run(folder)["attempts"][0]["steps"][0]
        (folder / entry["reply"]).write_text("a" * 5000 + "b" * loopapi.STEP_TEXT_CHARS, encoding="utf-8")
        step = loopapi.run_detail(self.project, run)["attempts"][0]["steps"][0]
        self.assertEqual(set(step), {"step", "try", "message", "reply", "findings"})
        self.assertEqual(step["reply"], "b" * loopapi.STEP_TEXT_CHARS)
        self.assertIn("Make it pass.", step["message"])
        self.assertEqual(step["findings"], "")

    def test_shape_ok_knows_the_new_ops(self):
        good = [{"op": "pause", "run": "r"}, {"op": "resume", "run": "r"}, {"op": "resume", "run": "r", "choice": "redo"},
                {"op": "answer", "run": "r", "answer": "approve"}, {"op": "answer", "run": "r", "answer": "reject", "note": "n"},
                {"op": "restore", "flow": "f", "version": "v", "rev": ""}, {"op": "start", "flow": "f", "settings": {}}]
        bad = [{"op": "pause"}, {"op": "resume", "run": "r", "choice": 1}, {"op": "answer", "run": "r"}, {"op": "restore", "flow": "f", "version": "v"},
               {"op": "start", "flow": "f", "settings": "x"}, {"op": "pause", "run": "r", "x": "y"}]
        self.assertEqual([loopapi.shape_ok(r) for r in good], [True] * len(good))
        self.assertEqual([loopapi.shape_ok(r) for r in bad], [False] * len(bad))


class EntryPointTests(Base):
    """`python3 -P -m agentgraph.loopapi [--project DIR]` as the Desktop bridge runs it: one JSON request line on stdin, one JSON line on stdout, the real
    interpreter against a temp structure folder (`AGENTGRAPH_PERSONAL`, so the live config is never read) and a temp project."""

    REPO = Path(__file__).resolve().parent.parent

    def call(self, request, project=True, expect_exit=None, env=None):
        stdin = request if isinstance(request, str) else json.dumps(request) + "\n"
        personal = self.tmp / "personal"
        if not personal.exists():
            personal.mkdir()
            (personal / "structure").symlink_to(self.structure, target_is_directory=True)
        environment = {**os.environ, "PYTHONPATH": str(self.REPO), "PYTHONIOENCODING": "utf-8", "AGENTGRAPH_PERSONAL": str(personal), **(env or {})}
        done = subprocess.run([sys.executable, "-P", "-m", "agentgraph.loopapi", *(["--project", str(self.project)] if project else [])], input=stdin,
                              capture_output=True, text=True, encoding="utf-8", cwd=self.REPO, env=environment, timeout=60)
        self.assertNotIn("Traceback", done.stderr)
        lines = done.stdout.split("\n")
        self.assertEqual((len(lines), lines[-1]), (2, ""), done.stdout)  # exactly one line, ended by a newline, and nothing else
        doc = json.loads(lines[0])
        self.assertIsInstance(doc, dict)
        self.assertEqual(done.returncode, 0 if "error" not in doc else 1, (done.returncode, doc))
        return doc

    def error(self, doc, status, words="", live=None):
        """An error reply: `error` and `status` (and `rev` for a stale write). `live` (bool) is carried only by a refused `resume`: pass the expected value there, and it is
        required then; on every other reply it must be absent."""
        self.assertEqual(set(doc) - {"rev", "live"}, {"error", "status"})
        if live is None:
            self.assertNotIn("live", doc)
        else:
            self.assertEqual(doc.get("live"), live)
        self.assertEqual(doc["status"], status)
        self.assertTrue(isinstance(doc["error"], str) and doc["error"] and "\n" not in doc["error"])
        self.assertIn(words, doc["error"])
        return doc

    def test_the_list_request_answers_the_loops_and_the_runs_of_the_project(self):
        run = self.finished()
        doc = self.call({"op": "read"})
        self.assertEqual(set(doc), {"project", "scratch", "loops", "orphans", "runs"})
        self.assertEqual((doc["project"], doc["scratch"]), (str(self.project), False))
        self.assertEqual([item["flow"] for item in doc["loops"]], ["pair", "self"])
        self.assertEqual([row["run"] for row in doc["runs"]], [run])
        self.assertEqual(doc, json.loads(json.dumps(loopapi.listing(self.structure, self.project, None))))  # the page's own answer

    def test_the_list_request_with_no_project_lists_the_loops_and_no_runs(self):
        self.finished()
        doc = self.call({"op": "read"}, project=False)
        self.assertEqual((doc["project"], doc["runs"], [item["flow"] for item in doc["loops"]]), ("", [], ["pair", "self"]))

    def test_one_run_is_read_and_an_unknown_run_is_404(self):
        run = self.finished()
        doc = self.call({"op": "read", "run": run})
        self.assertEqual((doc["run"]["run"], doc["run"]["status"]), (run, "passed"))
        self.error(self.call({"op": "read", "run": "20260101-000000-abcd"}), 404, "no run")
        self.error(self.call({"op": "read", "run": run}, project=False), 404)

    def test_save_then_list_shows_it_and_a_stale_rev_is_409_with_the_current_rev(self):
        saved = self.call({"op": "save", "flow": "self", "settings": GOOD, "rev": ""})
        self.assertEqual(set(saved), {"ok", "settings", "rev", "before"})
        self.assertTrue(saved["ok"])
        entry = next(item for item in self.call({"op": "read"})["loops"] if item["flow"] == "self")
        self.assertEqual((entry["rev"], entry["settings"]["limits"]), (saved["rev"], {"attempts": 3}))
        stale = self.error(self.call({"op": "save", "flow": "self", "settings": GOOD, "rev": ""}), 409, "changed")
        self.assertEqual(stale["rev"], saved["rev"])
        self.error(self.call({"op": "remove", "flow": "self", "rev": ""}), 409, "changed")

    def test_a_refusal_is_the_400_document_and_a_bad_shape_is_400(self):
        self.error(self.call({"op": "save", "flow": "self", "settings": {"limits": {"attempts": 0}}, "rev": ""}), 400, "attempts")
        self.error(self.call({"op": "save", "flow": "self", "rev": ""}), 400, "expected")
        self.error(self.call({"op": "teleport"}), 400, "expected")
        self.error(self.call({"op": "cancel", "run": 7}), 400, "expected")
        self.error(self.call({"op": "read", "run": 7}), 400)
        self.error(self.call({"op": "read", "extra": 1}), 400)
        self.error(self.call({"op": "save", "flow": "nope", "settings": GOOD, "rev": ""}), 400)

    def test_restore_and_remove_change_the_saved_loop(self):
        first = self.call({"op": "save", "flow": "self", "settings": GOOD, "rev": ""})
        second = self.call({"op": "save", "flow": "self", "settings": {**GOOD, "limits": {"attempts": 5}}, "rev": first["rev"]})
        version = next(item for item in self.call({"op": "read"})["loops"] if item["flow"] == "self")["versions"][0]["version"]
        restored = self.call({"op": "restore", "flow": "self", "version": version, "rev": second["rev"]})
        self.assertEqual((restored["ok"], restored["rev"], restored["settings"]["limits"]), (True, first["rev"], {"attempts": 3}))
        self.assertEqual(self.call({"op": "remove", "flow": "self", "rev": first["rev"]})["before"]["limits"], {"attempts": 3})
        self.error(self.call({"op": "restore", "flow": "self", "version": "20260101T000000-000001", "rev": ""}), 400)

    def test_start_is_refused_in_words_without_a_model_call_and_with_no_project(self):
        self.call({"op": "save", "flow": "self", "settings": GOOD, "rev": ""})
        doc = self.call({"op": "start", "flow": "self"})  # no goal anywhere: an `invalid` run, no executor is made
        self.assertEqual((doc["ok"], doc["status"], "goal" in doc["reason"]), (True, "invalid", True))
        self.assertEqual(looprun.read_run(looprun.run_dir(self.project, doc["run"]))["status"], "invalid")
        self.error(self.call({"op": "start", "flow": "self", "goal": "g"}, project=False), 400, "project")
        self.error(self.call({"op": "start", "flow": "self", "workdir": "relative"}), 400, "absolute")

    def test_cancel_pause_resume_and_answer_answer_as_the_page_does(self):
        run = self.finished()
        self.error(self.call({"op": "cancel", "run": run}), 409)
        self.error(self.call({"op": "pause", "run": run}), 409)
        self.error(self.call({"op": "resume", "run": run}), 409, live=False)
        self.error(self.call({"op": "answer", "run": run, "answer": "approve"}), 409)
        self.error(self.call({"op": "cancel", "run": "20260101-000000-abcd"}), 404)
        self.error(self.call({"op": "cancel", "run": run}, project=False), 400, "project")
        queued = QueuedNeverStartedTests("test_cancel_of_a_never_started_run_answers_cancelled")
        queued.structure, queued.project = self.structure, self.project
        waiting, folder = queued.queued(age=60)
        self.assertEqual(self.call({"op": "cancel", "run": waiting}), {"ok": True, "run": waiting, "result": "cancelled"})
        self.assertEqual(looprun.read_run(folder)["status"], "cancelled")

    def test_garbage_empty_and_oversized_input_is_one_error_line(self):
        for text in ("not json\n", "", "\n", "[1]\n", "7\n", "null\n", "{\"op\": \n", "\u00e9\n\xff", "{}\n", '{"op": "read"}\n{"op": "read"}\n'):
            with self.subTest(text=text):
                self.error(self.call(text), 400)
        self.error(self.call(json.dumps({"op": "save", "flow": "self", "settings": {"goal": "x" * 70000}, "rev": ""})), 400, "large")

    def test_the_default_structure_is_the_one_the_page_server_uses(self):
        doc = self.call({"op": "read"}, env={"AGENTGRAPH_PERSONAL": str(self.tmp / "personal")})
        self.assertEqual([item["flow"] for item in doc["loops"]], ["pair", "self"])
        elsewhere = self.tmp / "empty"
        (elsewhere / "structure").mkdir(parents=True)
        self.assertEqual(self.call({"op": "read"}, env={"AGENTGRAPH_PERSONAL": str(elsewhere)})["loops"], [])


class AnsweredTests(Base):
    """`answered`: a waiting run whose answer is saved and was not taken yet (a controller takes it at the next `resume`)."""

    REPO, call = EntryPointTests.REPO, EntryPointTests.call

    def waiting(self):
        looprun.save_settings(self.structure, "pair", {"version": 1, "flow": "pair", "limits": {"attempts": 3}, "check": {"command": "exit 0"}, "approval": "before_pass"})
        executor = looprun.ScriptedExecutor({"worker": [{}], "reviewer": [{"text": "Fine.\nVERDICT: PASS"}]})

        def answer_file(controller, path):
            raise Kill()  # the controller dies while it waits
        before = set(looprun.list_runs(self.project))
        with mock.patch.object(looprun.Controller, "_answer_file", answer_file), self.assertRaises(Kill):
            looprun.start(self.project, "pair", structure=self.structure, goal="Ship it.", wait=True, executor=executor)
        run, = set(looprun.list_runs(self.project)) - before
        return run, executor

    def seen(self, run):
        detail = loopapi.run_detail(self.project, run)["run"]
        row = next(r for r in loopapi.listing(self.structure, self.project, None)["runs"] if r["run"] == run)
        return detail["answered"], row["answered"], detail["status"]

    def test_a_saved_answer_that_was_not_taken_says_answered_in_the_detail_and_the_rows_until_a_controller_takes_it(self):
        run, executor = self.waiting()
        self.assertEqual(self.seen(run), (False, False, "waiting"))
        self.assertEqual(loopapi.answer_run(self.project, run, "approve", "go"), {"run": run, "answered": True, "live": False})
        self.assertEqual(self.seen(run), (True, True, "waiting"))
        with self.assertRaises(loopapi.ApiError) as caught:  # the words of the refusal are the ones it always had
            loopapi.answer_run(self.project, run, "reject")
        self.assertEqual((caught.exception.status, str(caught.exception)), (409, f"run {run} already has an answer that was not taken yet"))
        executor.hook = None
        looprun.resume(looprun.run_dir(self.project, run), wait=True, executor=executor)
        self.assertEqual(self.seen(run), (False, False, "passed"))

    def test_v11_a_the_state_and_the_saved_answer_are_read_as_one_moment_even_when_a_controller_takes_the_answer_between_the_reads(self):
        run, executor = self.waiting()
        loopapi.answer_run(self.project, run, "approve", "go")
        folder = looprun.run_dir(self.project, run)
        real = looprun.read_run

        def taken_after_the_read(path):
            state = real(path)
            if (Path(path) / "answer.json").exists() and state.get("status") == "waiting":  # a live controller takes the answer right after the page read the record
                moved = dict(state, status="running", waiting=None)
                (Path(path) / "run.json").write_text(json.dumps(moved))
                (Path(path) / "answer.json").unlink()
            return state
        with mock.patch.object(looprun, "read_run", taken_after_the_read):
            detail = loopapi.run_detail(self.project, run)["run"]
        self.assertEqual((detail["status"], detail["answered"]), ("waiting", True))  # the record the page got says waiting, and the answer was there when it did
        (folder / "run.json").write_text(json.dumps(dict(real(folder), status="waiting", waiting={"step": "judge:reviewer", "outcome": "pass"})))
        (folder / "answer.json").write_text(json.dumps({"answer": "approve", "note": "", "step": "judge:reviewer", "time": 1}))
        with mock.patch.object(looprun, "read_run", taken_after_the_read):
            row = next(r for r in loopapi.listing(self.structure, self.project, None)["runs"] if r["run"] == run)
        self.assertEqual((row["status"], row["answered"]), ("waiting", True))

    def test_v11_d_the_reply_to_an_answer_says_whether_a_controller_holds_the_run_so_the_page_need_not_resume(self):
        run, _ = self.waiting()
        folder = looprun.run_dir(self.project, run)
        with LockHolder(folder / "lock"):  # a controller started between the page's read and the answer
            self.assertEqual(loopapi.answer_run(self.project, run, "approve"), {"run": run, "answered": True, "live": True})
            error = self.refused(lambda: loopapi.resume(self.project, run), 409)
            self.assertEqual(error.body()["live"], True)  # "a controller is on it" and not "the run was not started"

    def test_v11_d_a_resume_that_is_refused_for_another_reason_says_live_false(self):
        run = self.finished()
        error = self.refused(lambda: loopapi.resume(self.project, run), 409)
        self.assertEqual(error.body()["live"], False)

    def refused(self, call, status):
        with self.assertRaises(loopapi.ApiError) as caught:
            call()
        self.assertEqual(caught.exception.status, status)
        return caught.exception

    def test_a_run_that_is_not_waiting_is_never_answered(self):
        run = self.finished()
        self.assertEqual(self.seen(run), (False, False, "passed"))
        (looprun.run_dir(self.project, run) / "answer.json").write_text("{}")  # a file left in a run that is over says nothing
        self.assertEqual(self.seen(run)[:2], (False, False))

    def test_the_entry_point_carries_answered_too(self):
        run, _ = self.waiting()
        loopapi.answer_run(self.project, run, "approve")
        out = self.call({"op": "read", "run": run})  # the real interpreter, as the bridge runs it
        self.assertIs(out["run"]["answered"], True)
        listed = self.call({"op": "read"})
        self.assertIs(next(r for r in listed["runs"] if r["run"] == run)["answered"], True)


class FinalCancelTests(Base):
    REPO, call = EntryPointTests.REPO, EntryPointTests.call

    def test_v8b3_3_a_cancel_of_a_final_run_is_409_in_words_through_the_entry_point_and_leaves_no_request(self):
        run = self.finished()
        doc = self.call({"op": "cancel", "run": run}, expect_exit=1)
        self.assertEqual((doc["status"], doc["error"]), (409, f"run {run} is already passed"))
        self.assertFalse((looprun.run_dir(self.project, run) / "cancel").exists())


class EntryPointFailureTests(Base):
    """`main` maps a failure of the operation as the page server's `/api/loop` route does (`server.py`): `ValueError` 400 with its own words (a failed read: 500), `OSError` 500
    ("could not make the change: ..." for a write, "could not read the loops: ..." for a read), `ApiError` as it is. No input makes the real `post` raise a
    `ValueError` or an `OSError` (every bad value is refused as an `ApiError` first), so the mapping is tested by making `post`, `listing` and `run_detail` raise."""

    def run_main(self, request, raises, target="post"):
        import io
        stdin, stdout = io.BytesIO((json.dumps(request) + "\n").encode()), io.StringIO()
        with mock.patch.object(loopapi, target, side_effect=raises):
            code = loopapi.main(["--project", str(self.project), "--structure", str(self.structure)], stdin=stdin, stdout=stdout)
        lines = stdout.getvalue().split("\n")
        self.assertEqual((len(lines), lines[-1]), (2, ""))
        return code, json.loads(lines[0])

    def test_a_value_error_is_400_with_its_own_words_as_the_page_says_it(self):
        code, doc = self.run_main({"op": "cancel", "run": "20250101T000000-aaaaaaaa"}, ValueError("embedded null byte"))
        self.assertEqual((code, doc), (1, {"error": "embedded null byte", "status": 400}))

    def test_an_os_error_is_500_in_the_pages_words_for_a_write_and_for_a_read(self):
        code, doc = self.run_main({"op": "pause", "run": "20250101T000000-aaaaaaaa"}, OSError(28, "No space left on device"))
        self.assertEqual((code, doc["status"]), (1, 500))
        self.assertEqual(doc["error"], "could not make the change: [Errno 28] No space left on device")
        code, doc = self.run_main({"op": "read"}, OSError(13, "Permission denied"), "listing")
        self.assertEqual((code, doc["status"], doc["error"]), (1, 500, "could not read the loops: [Errno 13] Permission denied"))
        code, doc = self.run_main({"op": "read", "run": "20250101T000000-aaaaaaaa"}, ValueError("bad"), "run_detail")
        self.assertEqual((code, doc), (1, {"error": "could not read the loops: bad", "status": 500}))  # a read that raised ValueError is 500 on the page too

    def test_v11_f_an_error_message_in_the_reply_has_a_length_cap_whatever_raised_it(self):
        long = "x" * 5000
        for raises, status in ((loopapi.ApiError(400, long, rev="a" * 64), 400), (ValueError(long), 400), (OSError(5, long), 500)):
            with self.subTest(raises=type(raises).__name__):
                code, doc = self.run_main({"op": "cancel", "run": "20250101T000000-aaaaaaaa"}, raises)
                self.assertEqual((code, doc["status"]), (1, status))
                self.assertLessEqual(len(doc["error"]), loopapi.ERROR_CHARS)
                self.assertTrue(doc["error"].startswith("x" * 50 if not isinstance(raises, OSError) else "could not make the change: [Errno 5] xx"))
                if isinstance(raises, loopapi.ApiError):
                    self.assertEqual(doc["rev"], "a" * 64)  # the extra fields are not cut
        code, doc = self.run_main({"op": "read"}, OSError(13, long), "listing")
        self.assertLessEqual(len(doc["error"]), loopapi.ERROR_CHARS)
        code, doc = self.run_main({"op": "cancel", "run": "20250101T000000-aaaaaaaa"}, loopapi.ApiError(400, "short words"))
        self.assertEqual(doc["error"], "short words")  # a message under the cap is untouched

    def test_an_api_error_and_any_other_exception_keep_their_mapping(self):
        code, doc = self.run_main({"op": "cancel", "run": "20250101T000000-aaaaaaaa"}, loopapi.ApiError(409, "nope", rev="a" * 64))
        self.assertEqual((code, doc), (1, {"error": "nope", "rev": "a" * 64, "status": 409}))
        code, doc = self.run_main({"op": "cancel", "run": "20250101T000000-aaaaaaaa"}, RuntimeError("boom"))
        self.assertEqual((code, doc["status"]), (1, 500))
        self.assertIn("RuntimeError: boom", doc["error"])


class QueuedNeverStartedTests(Base):
    """A run whose detached controller never came (round 2): what the page API shows and does."""

    def queued(self, age=0):
        looprun.save_settings(self.structure, "self", {"version": 1, "flow": "self", "limits": {"attempts": 3}, "check": {"command": TRUE, "timeout": 20}})
        with mock.patch.object(looprun.subprocess, "Popen"):
            run = looprun.start(self.project, "self", structure=self.structure, goal="g", executor=looprun.ScriptedExecutor([{}]))
        folder = looprun.run_dir(self.project, run)
        for name in ("run.json", "definition.json"):
            data = json.loads((folder / name).read_text())
            data["created"] -= age
            (folder / name).write_text(json.dumps(data))
        return run, folder

    def refused(self, call, status):
        with self.assertRaises(loopapi.ApiError) as caught:
            call()
        self.assertEqual(caught.exception.status, status)
        return caught.exception

    def test_a_queued_run_with_no_controller_for_30_seconds_is_listed_and_shown_interrupted(self):
        run, folder = self.queued(age=60)
        row = next(r for r in loopapi.listing(self.structure, self.project, None)["runs"] if r["run"] == run)
        self.assertEqual(row["status"], "interrupted")
        self.assertEqual(loopapi.run_detail(self.project, run)["run"]["status"], "interrupted")
        self.assertEqual(json.loads((folder / "run.json").read_text())["status"], "queued")  # shown, not stored
        self.assertFalse((folder / "lock").exists())  # looking made no file

    def test_a_young_queued_run_is_still_queued_and_cannot_be_resumed(self):
        run, _ = self.queued(age=1)
        row = next(r for r in loopapi.listing(self.structure, self.project, None)["runs"] if r["run"] == run)
        self.assertEqual(row["status"], "queued")
        self.assertEqual(self.refused(lambda: loopapi.resume(self.project, run), 409).status, 409)

    def test_v8b8_resume_and_cancel_of_a_run_a_controller_holds_answer_at_once_and_do_not_wait_for_the_lock(self):
        run, folder = self.queued(age=60)
        with LockHolder(folder / "lock"), mock.patch.object(looprun, "LOCK_WAIT", 8.0):  # a wait that is long enough to be seen on a loaded machine
            started = time.monotonic()
            self.refused(lambda: loopapi.resume(self.project, run), 409)
            self.assertLess(time.monotonic() - started, 4.0)
            started = time.monotonic()
            self.assertEqual(loopapi.cancel(self.project, run), {"run": run})
            self.assertLess(time.monotonic() - started, 4.0)
        self.assertTrue((folder / "cancel").exists())
        self.assertEqual(looprun.read_run(folder)["status"], "queued")

    def test_cancel_of_a_never_started_run_answers_cancelled(self):
        run, folder = self.queued(age=60)
        self.assertEqual(loopapi.cancel(self.project, run), {"run": run, "result": "cancelled"})
        self.assertEqual(looprun.read_run(folder)["status"], "cancelled")

    def test_resume_of_a_never_started_run_with_a_changed_definition_is_400_and_leaves_it(self):
        run, folder = self.queued(age=60)
        definition = json.loads((folder / "definition.json").read_text())
        definition["steps"][0]["on"]["returned"] = "done"
        (folder / "definition.json").write_text(json.dumps(definition))
        with mock.patch.object(looprun.subprocess, "Popen") as popen:
            error = self.refused(lambda: loopapi.resume(self.project, run), 400)
        self.assertIn("steps_sha256", str(error.message))
        self.assertFalse(popen.called)
        self.assertEqual(looprun.read_run(folder)["status"], "queued")


if __name__ == "__main__":
    unittest.main()


class TimedSaveTests(Base):
    """The page says what a timed loop's schedule is on every save: leaving `timing` out is refused (it would be a guess), null removes it."""
    TIMED = {"check": {"command": TRUE}, "limits": {"attempts": 3, "cost": 1, "attempt_seconds": 100}, "timing": {"kind": "interval", "every": 30, "ticks": 4}}
    FORM = {"check": {"command": FALSE}, "limits": {"attempts": 2, "cost": 1, "attempt_seconds": 100}}  # no timing key

    def stored(self):
        return json.loads(looprun.settings_path(self.structure, "self").read_text())

    def test_a_save_with_no_timing_key_for_a_timed_loop_is_refused_and_writes_nothing(self):
        first = loopapi.save(self.structure, "self", self.TIMED, "")
        before = looprun.settings_path(self.structure, "self").read_bytes()
        for form in (self.FORM, {**self.FORM, "limits": {"attempts": 2, "cost": 1}}):
            with self.subTest(form=form), self.assertRaises(loopapi.ApiError) as caught:
                loopapi.save(self.structure, "self", form, first["rev"])
            self.assertEqual(caught.exception.status, 400)
            self.assertIn("timed", caught.exception.message)
            self.assertIn("agentgraph loop set self --timing-file", caught.exception.message)
            self.assertIn("--no-timing", caught.exception.message)
            self.assertEqual(looprun.settings_path(self.structure, "self").read_bytes(), before)

    def test_an_explicit_null_removes_the_schedule_and_a_block_replaces_it(self):
        first = loopapi.save(self.structure, "self", self.TIMED, "")
        second = loopapi.save(self.structure, "self", {**self.FORM, "timing": None}, first["rev"])
        self.assertNotIn("timing", self.stored())
        self.assertNotIn("timing", second["settings"])
        self.assertEqual(second["before"]["timing"]["every"], 30)
        third = loopapi.save(self.structure, "self", {**self.TIMED, "timing": {"kind": "interval", "every": 60, "ticks": 2}}, second["rev"])
        self.assertEqual(self.stored()["timing"]["every"], 60)
        with self.assertRaises(loopapi.ApiError):  # an explicit block is validated: this one needs limits.attempt_seconds
            loopapi.save(self.structure, "self", {**self.TIMED, "limits": {"attempts": 2, "cost": 1}}, third["rev"])

    def test_undo_of_a_restore_that_made_a_loop_timed_leaves_it_untimed(self):
        """The page's Undo sends `before` with the schedule it had: for an untimed loop that is null, not nothing."""
        plain = loopapi.save(self.structure, "self", {"check": {"command": FALSE}, "limits": {"attempts": 2, "cost": 1}}, "")
        timed = loopapi.save(self.structure, "self", self.TIMED, plain["rev"])
        undo = {**timed["before"], "timing": timed["before"].get("timing")}  # what the page builds
        loopapi.save(self.structure, "self", undo, timed["rev"])
        self.assertNotIn("timing", self.stored())

    def test_a_save_that_sends_its_own_timing_or_a_loop_with_none_is_unchanged(self):
        first = loopapi.save(self.structure, "self", self.TIMED, "")
        changed = {**self.TIMED, "timing": {"kind": "interval", "every": 60, "ticks": 2}}
        second = loopapi.save(self.structure, "self", changed, first["rev"])
        self.assertEqual(self.stored()["timing"]["every"], 60)
        plain = loopapi.save(self.structure, "pair", {"limits": {"attempts": 2}}, "")
        self.assertNotIn("timing", plain["settings"])
        self.assertNotIn("timing", json.loads(looprun.settings_path(self.structure, "pair").read_text()))
        self.assertTrue(second["rev"])
