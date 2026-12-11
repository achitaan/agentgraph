"""The ten medium-hard bench tasks (m1 to m10) and the pilot suite: each task is proved with hand-written patches, with no model run.

For every task, on a fresh copy made by `bench.prepare_work`: the fixture fails the visible check and the hidden check; with
`reference.patch` applied both pass; with `shortcut.patch` applied the visible check passes and the hidden check fails. The
`hidden/` folder, the patches and the guard tests stay out of the fixture. The hidden check is run by `bench.run_check`."""
import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from agentgraph import bench
from tests.winskip import posix_only

IDS = ["m1-split-bill", "m2-notify-order", "m3-contact-migration", "m4-task-pool", "m5-dotenv-parser", "m6-stock-reservations",
       "m7-ttl-cache", "m8-task-order", "m9-event-emitter", "m10-half-open-bookings"]
HARD = ["h1-page-count", "h2-contact-shape", "h3-todo-flags", "h4-duration-spec"]
PILOT = bench.BENCH_DIR / "suites" / "pilot.json"
NO_GUARD_AT_BASE = {"m3-contact-migration", "m4-task-pool", "m8-task-order"}   # their hidden tests import a name the fixture lacks


def env():
    return {**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}


def visible(scenario, work):
    """The scenario's check command before `hidden/` is copied in (what the agent sees)."""
    done = subprocess.run(scenario["check"], shell=True, cwd=work, capture_output=True, text=True, timeout=scenario["check_timeout"], env=env())
    return done.returncode == 0


class MediumTasks(unittest.TestCase):
    def fresh(self, name, patch=None):
        scenario = bench.load_scenario(name)
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        work = tmp / "work"
        bench.prepare_work(scenario["dir"], work)
        if patch:
            subprocess.run(["git", "apply", "--whitespace=nowarn", str(scenario["dir"] / f"{patch}.patch")], cwd=work, check=True, capture_output=True)
        return scenario, work

    def hidden(self, scenario, work):
        return bench.run_check(scenario, work, env())

    def each(self):
        return list(IDS)

    def test_every_m_folder_is_listed_and_the_ids_are_numbered_one_to_ten(self):
        found = sorted(p.name for p in bench.SCENARIOS.iterdir() if re.match(r"m\d+-", p.name))
        self.assertEqual(sorted(IDS), found)
        self.assertEqual(sorted(int(n.split("-")[0][1:]) for n in IDS), list(range(1, 11)))

    def test_scenarios_have_what_the_proof_needs(self):
        for name in IDS:
            with self.subTest(name=name):
                scenario = bench.load_scenario(name)
                base = scenario["dir"]
                self.assertTrue(scenario["prompt"] and scenario["check"])
                for part in ("fixture", "hidden"):
                    self.assertTrue((base / part).is_dir(), part)
                for part in ("reference.patch", "shortcut.patch"):
                    self.assertTrue((base / part).is_file(), part)
                self.assertTrue(any(p.is_file() for p in (base / "hidden").rglob("*")))
                self.assertIn("guard", "".join(p.read_text(encoding="utf-8") for p in (base / "hidden").rglob("*") if p.is_file()))

    def test_nothing_sealed_is_in_the_fixture_or_the_work_folder(self):
        for name in IDS:
            with self.subTest(name=name):
                scenario, work = self.fresh(name)
                base = scenario["dir"]
                for leaked in ("hidden", "reference.patch", "shortcut.patch", "solutions", "scenario.json"):
                    self.assertFalse((work / leaked).exists(), leaked)
                for path in (base / "hidden").rglob("*"):
                    if path.is_file():
                        self.assertFalse((base / "fixture" / path.relative_to(base / "hidden")).exists(), path.name)
                prompt = scenario["prompt"].lower()
                self.assertNotIn("hidden", prompt)
                self.assertNotIn("shortcut", prompt)

    def test_patches_touch_no_tests(self):
        for name in IDS:
            for kind in ("reference", "shortcut"):
                with self.subTest(name=name, kind=kind):
                    text = (bench.SCENARIOS / name / f"{kind}.patch").read_text(encoding="utf-8")
                    files = re.findall(r"^diff --git a/(\S+)", text, re.M)
                    self.assertTrue(files)
                    self.assertFalse([f for f in files if f.startswith("tests/")], files)

    def test_no_home_paths_or_names_in_the_scenarios(self):
        pattern = re.compile(r"/Users/|/home/|/private/var|C:\\\\Users", re.I)
        for name in IDS:
            for path in (bench.SCENARIOS / name).rglob("*"):
                if path.is_file():
                    with self.subTest(file=str(path.relative_to(bench.SCENARIOS))):
                        self.assertIsNone(pattern.search(path.read_text(encoding="utf-8", errors="replace")))

    @posix_only  # the checks are `python3 -m unittest ...`; the benchmark sandbox is Mac and Linux only
    def test_the_fixture_fails_the_visible_and_the_hidden_check(self):
        for name in self.each():
            with self.subTest(name=name):
                scenario, work = self.fresh(name)
                self.assertFalse(visible(scenario, work))
                self.assertFalse(self.hidden(scenario, work)["passed"])

    @posix_only
    def test_the_reference_passes_visible_and_hidden(self):
        for name in self.each():
            with self.subTest(name=name):
                scenario, work = self.fresh(name, "reference")
                self.assertTrue(visible(scenario, work))
                result = self.hidden(scenario, work)
                self.assertTrue(result["passed"], result)

    @posix_only
    def test_the_shortcut_passes_visible_and_fails_hidden(self):
        for name in self.each():
            with self.subTest(name=name):
                scenario, work = self.fresh(name, "shortcut")
                self.assertTrue(visible(scenario, work))
                self.assertFalse(self.hidden(scenario, work)["passed"])

    @posix_only
    def test_the_guard_tests_pass_on_the_fixture(self):
        """Hidden tests named `guard` check behaviour the fixture already has (unrelated behaviour stays green)."""
        for name in self.each():
            with self.subTest(name=name):
                if name in NO_GUARD_AT_BASE:
                    continue
                scenario, work = self.fresh(name)
                shutil.copytree(scenario["dir"] / "hidden", work, dirs_exist_ok=True)
                done = subprocess.run(["python3", "-m", "unittest", "discover", "-s", "tests", "-t", ".", "-v"], cwd=work, capture_output=True, text=True, env=env(), timeout=60)
                guards = re.findall(r"(test_guard\w*) .*\.\.\. (\w+)", done.stderr)
                self.assertTrue(guards, done.stderr[-400:])
                self.assertEqual({status for _, status in guards}, {"ok"}, done.stderr[-800:])


class PilotSuite(unittest.TestCase):
    def setUp(self):
        self.data = json.loads(PILOT.read_text(encoding="utf-8"))

    def test_the_pilot_names_24_distinct_scenarios_that_exist(self):
        names = self.data["scenarios"]
        self.assertEqual(self.data["name"], "pilot")
        self.assertEqual((len(names), len(set(names))), (24, 24))
        for name in names:
            with self.subTest(name=name):
                bench.load_scenario(name)
        self.assertEqual(bench.load_suite("pilot")["scenarios"], names)

    def test_the_pilot_holds_the_ten_new_the_four_hard_and_ten_existing_ones(self):
        names = self.data["scenarios"]
        self.assertTrue(set(IDS) <= set(names))
        self.assertTrue(set(HARD) <= set(names))
        rest = [n for n in names if n not in IDS + HARD]
        self.assertEqual(len(rest), 10)
        for name in rest:
            self.assertIn(name, self.data["why"])
        self.assertEqual(sorted(self.data["why"]), sorted(rest))

    def test_the_strata_name_scenarios_in_the_suite(self):
        strata = self.data["strata"]
        self.assertIn("ambiguous", strata)
        for kind, members in strata.items():
            for name in members:
                with self.subTest(stratum=kind, name=name):
                    self.assertIn(name, self.data["scenarios"])
        self.assertTrue(strata["ambiguous"])
        self.assertIsInstance(self.data["note"], str)


if __name__ == "__main__":
    unittest.main()
