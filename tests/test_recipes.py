"""Scoped procedural recipes (agentgraph/recipes.py): strict cards, the generated index, approval before matching,
the three usage stages, model-drift rechecks, retirement, and the `agentgraph recipe` / `agentgraph mark` commands."""
import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path

from agentgraph import ledger, recipes
from tests.winskip import needs_symlinks

ROOT = Path(__file__).resolve().parent.parent


def fields(**overrides):
    base = {"recipe_id": "fix-flaky-test", "title": "Fix a flaky test", "tags": ["tests", "flaky"],
            "roles": ["implementer"], "prerequisites": ["the failure is intermittent"],
            "steps": ["Run the test 5 times", "Seed the random generator", "Run it 5 times again"],
            "check": "python3 -m unittest tests.test_x", "stop_condition": "still flaky after 3 attempts: escalate",
            "counterexample": "the test fails every time (a real bug, not flakiness)", "evidence_ids": ["task:t1/n2"]}
    base.update(overrides)
    return base


class Base(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name)
        self.dir = self.base / "project" / ".opencode" / "recipes"

    def add(self, now=100.0, **overrides):
        return recipes.add(self.dir, now=now, **fields(**overrides))

    def active(self, recipe_id="fix-flaky-test", fingerprint="models-a", now=100.0, **overrides):
        return self.add(recipe_id=recipe_id, approve=True, model_fingerprint=fingerprint, now=now, **overrides)


class CardTests(Base):
    def test_add_writes_a_readable_draft_card_that_round_trips(self):
        card = self.add()
        self.assertEqual(card["status"], "draft")
        self.assertIsNone(card["approved_at"])
        self.assertEqual(card["usage"], {"surfaced": 0, "loaded": 0, "followed": 0, "helped": 0, "hurt": 0})
        text = (self.dir / "fix-flaky-test.md").read_text(encoding="utf-8")
        self.assertTrue(text.startswith("---\n{\n"))
        for heading in ("# Fix a flaky test", "## Prerequisites", "## Steps", "1. Run the test 5 times",
                        "## Check", "## Stop condition", "## Counterexample (do not use when)"):
            self.assertIn(heading, text)
        self.assertEqual(recipes.parse(text, "fix-flaky-test"), card)
        self.assertEqual(recipes.show(self.dir, "fix-flaky-test"), card)
        self.assertFalse(any(name.startswith(".recipe-") for name in os.listdir(self.dir)), "no temporary file left")

    def test_a_hand_edit_to_the_body_is_what_is_read(self):
        self.add()
        path = self.dir / "fix-flaky-test.md"
        text = path.read_text(encoding="utf-8").replace("3. Run it 5 times again", "3. Run it 10 times\n   in a row")
        path.write_text(text.replace("None.", "- x"), encoding="utf-8")
        self.assertEqual(recipes.show(self.dir, "fix-flaky-test")["steps"][-1], "Run it 10 times in a row")

    def test_bad_ids_are_refused(self):
        for bad in ("A-upper", "-lead", "x", "a" * 65, "../escape", "a/b", "a_b", "", "a.md"):
            with self.subTest(id=bad), self.assertRaises(recipes.RecipeError):
                self.add(recipe_id=bad)
        self.assertFalse(self.dir.exists() and any(self.dir.glob("*.md")))

    def test_missing_required_fields_are_refused(self):
        for key in ("check", "counterexample", "stop_condition", "title"):
            with self.subTest(field=key), self.assertRaises(recipes.RecipeError) as raised:
                self.add(**{key: "   "})
            self.assertIn(key, str(raised.exception))
        with self.assertRaises(recipes.RecipeError):
            self.add(steps=[])
        with self.assertRaisesRegex(recipes.RecipeError, "tag or role"):
            self.add(tags=[], roles=[], presets=["fast"])
        with self.assertRaises(recipes.RecipeError):
            self.add(tags=["bad tag"])
        with self.assertRaises(recipes.RecipeError):
            self.add(check="# not a heading")
        with self.assertRaises(recipes.RecipeError):
            self.add(evidence_ids=["has space"])

    def test_a_second_card_with_the_same_id_is_refused(self):
        self.add()
        with self.assertRaisesRegex(recipes.RecipeError, "already exists"):
            self.add(title="Other")

    def test_show_refuses_traversal_and_reports_a_missing_card(self):
        outside = self.base / "secret.md"
        outside.write_text("x", encoding="utf-8")
        with self.assertRaises(recipes.RecipeError):
            recipes.show(self.dir, "../secret")
        with self.assertRaises(recipes.NotFound):
            recipes.show(self.dir, "no-such")

    def test_a_damaged_card_is_reported_never_guessed(self):
        self.add()
        self.add(recipe_id="other-one")
        (self.dir / "other-one.md").write_text("---\n{\"id\": \"other-one\"}\n---\n# T\n", encoding="utf-8")
        cards, problems = recipes.list_recipes(self.dir)
        self.assertEqual([card["id"] for card in cards], ["fix-flaky-test"])
        self.assertEqual([item["file"] for item in problems], ["other-one.md"])
        # a card claiming active without approval is refused
        path = self.dir / "fix-flaky-test.md"
        path.write_text(path.read_text(encoding="utf-8").replace('"status": "draft"', '"status": "active"'), encoding="utf-8")
        with self.assertRaisesRegex(recipes.RecipeError, "approved_at"):
            recipes.show(self.dir, "fix-flaky-test")

    def test_unknown_sections_and_mismatched_ids_are_refused(self):
        text = recipes.render({**recipes.show(self.dir, self.add()["id"])})
        with self.assertRaisesRegex(recipes.RecipeError, "unknown section"):
            recipes.parse(text + "\n## Notes\nx\n")
        with self.assertRaisesRegex(recipes.RecipeError, "file name"):
            recipes.parse(text, "another-id")


@needs_symlinks
class SymlinkTests(Base):
    def test_a_symlinked_card_is_never_read_or_overwritten(self):
        self.add()
        outside = self.base / "outside.md"
        outside.write_text("secret", encoding="utf-8")
        os.symlink(outside, self.dir / "linked.md")
        with self.assertRaisesRegex(recipes.RecipeError, "symlink"):
            recipes.show(self.dir, "linked")
        _cards, problems = recipes.list_recipes(self.dir)
        self.assertEqual([item["file"] for item in problems], ["linked.md"])
        with self.assertRaises(recipes.RecipeError):
            self.add(recipe_id="linked")
        self.assertEqual(outside.read_text(encoding="utf-8"), "secret")

    def test_a_symlinked_folder_index_or_log_is_refused(self):
        real = self.base / "elsewhere"
        real.mkdir()
        self.dir.parent.mkdir(parents=True)
        os.symlink(real, self.dir)
        with self.assertRaisesRegex(recipes.RecipeError, "symlink"):
            self.add()
        with self.assertRaisesRegex(recipes.RecipeError, "symlink"):
            recipes.list_recipes(self.dir)
        self.assertEqual(list(real.iterdir()), [])
        os.unlink(self.dir)
        self.active()
        target = self.base / "target.txt"
        target.write_text("keep", encoding="utf-8")
        (self.dir / recipes.USAGE_LOG).unlink(missing_ok=True)
        os.symlink(target, self.dir / recipes.USAGE_LOG)
        with self.assertRaisesRegex(recipes.RecipeError, "symlink"):
            recipes.record_use(self.dir, "fix-flaky-test", "loaded")
        os.unlink(self.dir / recipes.INDEX)
        os.symlink(target, self.dir / recipes.INDEX)
        with self.assertRaisesRegex(recipes.RecipeError, "symlink"):
            self.add(recipe_id="second-one")
        self.assertEqual(target.read_text(encoding="utf-8"), "keep")


class IndexTests(Base):
    def test_the_index_has_one_line_a_recipe_and_follows_every_write(self):
        self.add()
        self.active(recipe_id="review-diff", tags=["review"], roles=[], title="Review a diff")
        lines = (self.dir / "INDEX.md").read_text(encoding="utf-8").splitlines()
        entries = [line for line in lines if line.startswith("- ")]
        self.assertEqual(entries, ["- fix-flaky-test [draft] t:tests,flaky r:implementer: Fix a flaky test",
                                   "- review-diff [active] t:review: Review a diff"])
        recipes.approve(self.dir, "fix-flaky-test", model_fingerprint="models-a")
        self.assertIn("- fix-flaky-test [active]", (self.dir / "INDEX.md").read_text(encoding="utf-8"))
        recipes.retire(self.dir, "review-diff")
        self.assertIn("- review-diff [retired]", (self.dir / "INDEX.md").read_text(encoding="utf-8"))
        self.assertLess(max(len(line) for line in entries), 120)


class ApprovalAndMatchTests(Base):
    def test_a_draft_is_never_matched_until_approved(self):
        self.add()
        self.assertEqual(recipes.match(self.dir, tags=["flaky"])[0], [])
        approved = recipes.approve(self.dir, "fix-flaky-test", model_fingerprint="models-a", now=200.0)
        self.assertEqual((approved["status"], approved["approved_at"], approved["model_fingerprint"]),
                         ("active", 200.0, "models-a"))
        self.assertEqual([item["id"] for item in recipes.match(self.dir, tags=["flaky"])[0]], ["fix-flaky-test"])
        with self.assertRaisesRegex(recipes.RecipeError, "only a draft"):
            recipes.approve(self.dir, "fix-flaky-test")

    def test_approval_needs_evidence(self):
        with self.assertRaisesRegex(recipes.RecipeError, "evidence"):
            self.add(evidence_ids=[], approve=True, model_fingerprint="m")
        self.add(evidence_ids=[])
        with self.assertRaisesRegex(recipes.RecipeError, "evidence"):
            recipes.approve(self.dir, "fix-flaky-test", model_fingerprint="m")

    def test_role_preset_and_tag_scope(self):
        self.active()  # implementer; tests, flaky
        self.active(recipe_id="fast-review", roles=["reviewer"], presets=["fast"], tags=["review"], title="Fast review")
        self.active(recipe_id="any-role-tests", roles=[], tags=["tests"], title="Tests for any role")
        ids = lambda **query: [item["id"] for item in recipes.match(self.dir, **query)[0]]  # noqa: E731
        self.assertEqual(ids(role="implementer"), ["fix-flaky-test"])
        self.assertEqual(ids(role="reviewer"), ["fast-review"])
        self.assertEqual(ids(role="reviewer", preset="slow"), [])  # the preset is named on both sides and disagrees
        self.assertEqual(ids(preset="fast"), ["fast-review"])
        self.assertEqual(ids(tags=["tests", "flaky"]), ["fix-flaky-test", "any-role-tests"])  # two tags beat one
        self.assertEqual(ids(role="reviewer", tags=["tests"]), ["any-role-tests"])  # role-scoped one excluded
        self.assertEqual(ids(tags=["TESTS"], limit=1), ["any-role-tests"])  # a tie goes by id
        self.assertEqual(ids(tags=["nothing"]), [])
        with self.assertRaisesRegex(recipes.RecipeError, "unscoped"):
            recipes.match(self.dir)
        found = recipes.match(self.dir, role="implementer", tags=["flaky"])[0][0]
        self.assertEqual((found["score"], found["matched"]), (4, {"role": "implementer", "tags": ["flaky"]}))
        self.assertTrue(found["path"].endswith("fix-flaky-test.md"))

    def test_superseded_retired_and_needs_recheck_are_never_matched(self):
        self.active()
        self.active(recipe_id="newer-flaky")
        self.active(recipe_id="old-flaky")
        self.active(recipe_id="drifted-flaky", fingerprint="models-old")
        recipes.retire(self.dir, "old-flaky", reason="no longer used")
        recipes.retire(self.dir, "fix-flaky-test", superseded_by="newer-flaky")
        recipes.check_drift(self.dir, model_fingerprint="models-a")
        self.assertEqual([item["id"] for item in recipes.match(self.dir, tags=["flaky"])[0]], ["newer-flaky"])

    def test_record_surfaced_counts_only_what_match_returned(self):
        self.active()
        self.active(recipe_id="other-flaky", tags=["other"])
        recipes.match(self.dir, tags=["flaky"], record_surfaced=True, now=300.0)
        self.assertEqual(recipes.show(self.dir, "fix-flaky-test")["usage"]["surfaced"], 1)
        self.assertEqual(recipes.show(self.dir, "other-flaky")["usage"]["surfaced"], 0)
        rows = [json.loads(line) for line in (self.dir / "usage.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual([(row["id"], row["stage"], row["time"]) for row in rows], [("fix-flaky-test", "surfaced", 300.0)])


class UsageTests(Base):
    def test_the_three_stages_and_outcomes_are_counted_apart_and_logged(self):
        self.active()
        recipes.record_use(self.dir, "fix-flaky-test", "surfaced", now=1)
        recipes.record_use(self.dir, "fix-flaky-test", "loaded", now=2)
        recipes.record_use(self.dir, "fix-flaky-test", "followed", outcome="helped", ref="task:t9", now=3)
        recipes.record_use(self.dir, "fix-flaky-test", "followed", outcome="hurt", ref="task:t10", note="wrong scope", now=4)
        card = recipes.record_use(self.dir, "fix-flaky-test", "loaded", outcome="neutral", now=5)
        self.assertEqual(card["usage"], {"surfaced": 1, "loaded": 2, "followed": 2, "helped": 1, "hurt": 1})
        self.assertEqual(card["evidence_ids"], ["task:t1/n2", "task:t9"])
        self.assertEqual(card["counterevidence_ids"], ["task:t10"])
        rows = [json.loads(line) for line in (self.dir / "usage.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual([(row["stage"], row["outcome"]) for row in rows],
                         [("surfaced", None), ("loaded", None), ("followed", "helped"), ("followed", "hurt"), ("loaded", "neutral")])
        self.assertEqual(rows[3]["note"], "wrong scope")

    def test_bad_stage_or_outcome_is_refused(self):
        self.active()
        with self.assertRaises(recipes.RecipeError):
            recipes.record_use(self.dir, "fix-flaky-test", "used")
        with self.assertRaises(recipes.RecipeError):
            recipes.record_use(self.dir, "fix-flaky-test", "followed", outcome="great")
        with self.assertRaises(recipes.NotFound):
            recipes.record_use(self.dir, "missing-one", "loaded")


class DriftTests(Base):
    def test_a_model_change_flags_active_recipes_and_approval_clears_it(self):
        self.active(fingerprint="models-a")
        self.active(recipe_id="same-models", fingerprint="models-b")
        self.add(recipe_id="draft-one")
        self.active(recipe_id="unpinned-one", fingerprint="")
        result = recipes.check_drift(self.dir, model_fingerprint="models-b", now=500.0)
        self.assertEqual(result, {"current": "models-b", "flagged": ["fix-flaky-test"], "unpinned": ["unpinned-one"]})
        card = recipes.show(self.dir, "fix-flaky-test")
        self.assertEqual(card["status"], "needs_recheck")
        self.assertEqual(card["history"][-1]["status"], "needs_recheck")
        self.assertEqual(recipes.show(self.dir, "draft-one")["status"], "draft")
        self.assertEqual(recipes.check_drift(self.dir, model_fingerprint="models-b")["flagged"], [])
        again = recipes.approve(self.dir, "fix-flaky-test", model_fingerprint="models-b", now=600.0)
        self.assertEqual((again["status"], again["model_fingerprint"], again["approved_at"]), ("active", "models-b", 600.0))
        self.assertEqual([entry["status"] for entry in again["history"]], ["draft", "active", "needs_recheck", "active"])

    def test_without_a_current_fingerprint_drift_cannot_be_checked(self):
        self.active()
        with unittest.mock.patch.object(recipes, "current_fingerprint", return_value=""):
            with self.assertRaisesRegex(recipes.RecipeError, "model-fingerprint"):
                recipes.check_drift(self.dir)


class RetireTests(Base):
    def test_retire_and_supersede_keep_the_card_and_its_history(self):
        self.active()
        self.active(recipe_id="newer-flaky")
        card = recipes.retire(self.dir, "fix-flaky-test", superseded_by="newer-flaky", reason="newer is simpler", now=700.0)
        self.assertEqual((card["status"], card["superseded_by"]), ("superseded", "newer-flaky"))
        self.assertEqual(card["history"][-1], {"time": 700.0, "status": "superseded", "note": "newer is simpler"})
        self.assertTrue((self.dir / "fix-flaky-test.md").is_file())
        with self.assertRaisesRegex(recipes.RecipeError, "already superseded"):
            recipes.retire(self.dir, "fix-flaky-test")
        with self.assertRaisesRegex(recipes.RecipeError, "only a draft"):
            recipes.approve(self.dir, "fix-flaky-test")
        retired = recipes.retire(self.dir, "newer-flaky")
        self.assertEqual((retired["status"], retired["superseded_by"]), ("retired", None))

    def test_supersede_needs_an_existing_other_recipe(self):
        self.active()
        with self.assertRaises(recipes.NotFound):
            recipes.retire(self.dir, "fix-flaky-test", superseded_by="missing-one")
        with self.assertRaisesRegex(recipes.RecipeError, "itself"):
            recipes.retire(self.dir, "fix-flaky-test", superseded_by="fix-flaky-test")
        self.assertEqual(recipes.show(self.dir, "fix-flaky-test")["status"], "active")


class DefaultDirTests(unittest.TestCase):
    def test_the_nearest_project_opencode_folder_below_home(self):
        with tempfile.TemporaryDirectory() as base:
            home = Path(base) / "home"
            project = home / "work" / "project"
            (project / ".opencode").mkdir(parents=True)
            (project / "src" / "deep").mkdir(parents=True)
            with unittest.mock.patch.object(Path, "home", return_value=home):
                self.assertEqual(recipes.default_dir(project / "src" / "deep"), project / ".opencode" / "recipes")
                loose = home / "loose"
                loose.mkdir()
                self.assertEqual(recipes.default_dir(loose), loose / ".opencode" / "recipes")


class CommandTests(Base):
    def run_main(self, *args):
        output, errors = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
            status = recipes.main([*args])
        return status, output.getvalue(), errors.getvalue()

    def test_main_reports_errors_with_status_2(self):
        status, _out, errors = self.run_main("add", "--dir", str(self.dir), "--id", "Bad", "--title", "T")
        self.assertEqual(status, 2)
        self.assertIn("recipe:", errors)
        status, out, _errors = self.run_main("list", "--dir", str(self.dir), "--json")
        self.assertEqual((status, json.loads(out)), (0, {"recipes": [], "problems": []}))


class EndToEndTests(unittest.TestCase):
    """Through the launcher: `bin/agentgraph recipe ...` and `bin/agentgraph mark ...` (and the Python table)."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name)
        self.dir = self.base / "recipes"
        # no models baseline here, so nothing of the user's own setup is read for a fingerprint
        self.env = dict(os.environ, PYTHONPATH=str(ROOT), AGENTGRAPH_HOME=str(self.base / "home"))

    def agentgraph(self, *args):
        if os.name == "nt":
            command = [sys.executable, "-P", "-m", "agentgraph.cli", *args]
        else:
            command = [str(ROOT / "bin" / "agentgraph"), *args]
        return subprocess.run(command, capture_output=True, text=True, env=self.env, cwd=self.base, timeout=60)

    def recipe(self, *args):
        done = self.agentgraph("recipe", *args, "--dir", str(self.dir))
        self.assertEqual(done.returncode, 0, done.stderr)
        return done.stdout

    def test_recipe_lifecycle_end_to_end(self):
        self.recipe("add", "--id", "fix-flaky-test", "--title", "Fix a flaky test", "--tags", "tests,flaky",
                    "--roles", "implementer", "--prereq", "intermittent failure", "--step", "Run it 5 times",
                    "--step", "Seed it", "--check", "python3 -m unittest", "--stop", "3 attempts: escalate",
                    "--counterexample", "fails every time", "--evidence", "task:t1")
        self.assertEqual(json.loads(self.recipe("match", "--tags", "flaky", "--json"))["matches"], [])
        self.assertIn("active", self.recipe("approve", "fix-flaky-test", "--model-fingerprint", "models-a"))
        found = json.loads(self.recipe("match", "--role", "implementer", "--tags", "flaky", "--record-surfaced", "--json"))
        self.assertEqual([item["id"] for item in found["matches"]], ["fix-flaky-test"])
        self.recipe("record-use", "fix-flaky-test", "--stage", "loaded")
        card = json.loads(self.recipe("record-use", "fix-flaky-test", "--stage", "followed", "--outcome", "helped", "--json"))
        self.assertEqual(card["usage"], {"surfaced": 1, "loaded": 1, "followed": 1, "helped": 1, "hurt": 0})
        self.assertIn("## Steps", self.recipe("show", "fix-flaky-test"))
        drift = json.loads(self.recipe("check-drift", "--model-fingerprint", "models-b", "--json"))
        self.assertEqual(drift["flagged"], ["fix-flaky-test"])
        self.assertIn("needs_recheck", self.recipe("list", "--status", "needs_recheck"))
        self.recipe("approve", "fix-flaky-test", "--model-fingerprint", "models-b")
        self.assertIn("retired", self.recipe("retire", "fix-flaky-test", "--reason", "done"))
        self.assertIn("fix-flaky-test [retired]", (self.dir / "INDEX.md").read_text(encoding="utf-8"))
        bad = self.agentgraph("recipe", "approve", "../x", "--dir", str(self.dir))
        self.assertEqual(bad.returncode, 2)

    def test_python_table_runs_recipe_the_same_way(self):
        done = subprocess.run([sys.executable, "-P", "-m", "agentgraph.cli", "recipe", "list", "--dir", str(self.dir), "--json"],
                              capture_output=True, text=True, env=self.env, cwd=self.base, timeout=60)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(json.loads(done.stdout), {"recipes": [], "problems": []})

    def test_mark_end_to_end(self):
        home = self.base / "ledger"
        ledger.improved(home, 50.0, "a.md", "First")
        done = self.agentgraph("mark", "50", "--status", "superseded", "--counterevidence-ids", "case:9", "--home", str(home))
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn("superseded", done.stdout)
        row = ledger.changes(home)[0]
        self.assertEqual((row["status"], row["counterevidence_ids"]), ("superseded", ["case:9"]))
        missing = self.agentgraph("mark", "7", "--status", "superseded", "--home", str(home))
        self.assertEqual(missing.returncode, 2)


if __name__ == "__main__":
    unittest.main()
