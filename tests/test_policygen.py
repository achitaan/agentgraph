"""The policy generator (`agentgraph/policygen.py`). Synthetic files in scratch folders only."""
import contextlib
import io
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from agentgraph import policygen
from tests.winskip import needs_symlinks

HEAD = "title\nintro\n"


def files(**changes):
    base = {"fast": "first\nA\nB\nC\nD\nlast\n", "normal": "first\nA\nB\nC\nD\nlast\n",
            "ultra-fast": "first\nA\nB\nC\nD\nlast\n"}
    base.update(changes)
    return {name: text.encode() for name, text in base.items()}


def run(*argv):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = policygen.main(list(argv))
    return code, out.getvalue(), err.getvalue()


class SplitBuildTests(unittest.TestCase):
    def round_trip(self, given):
        source = policygen.split(given)
        self.assertEqual(policygen.render(policygen.parse(source)), given)
        return source

    def test_identical_files_have_no_blocks(self):
        source = self.round_trip(files())
        self.assertNotIn("<!-- only", source)

    def test_difference_in_the_middle_start_and_end(self):
        given = files(fast="FIRST\nA\nB\nX\nC\nD\nlast\n", normal="first\nA\nB\nC\nD\nlast\nmore\n",
                      **{"ultra-fast": "first\nA\nC\nD\nLAST\n"})
        source = self.round_trip(given)
        self.assertIn("<!-- only: fast -->", source)

    def test_trailing_newlines_and_blank_lines(self):
        given = files(fast="first\nA\n\n", normal="first\nA", **{"ultra-fast": "first\nA\n\n\n"})
        self.round_trip(given)

    def test_empty_and_single_newline_files(self):
        self.round_trip(files(fast="", normal="\n", **{"ultra-fast": "first\n"}))

    def test_line_in_one_preset_only(self):
        given = files(normal="first\nA\nB\nonly here\nC\nD\nlast\n")
        source = self.round_trip(given)
        self.assertIn("<!-- only: normal -->\nonly here\n<!-- end -->", source)

    def test_shared_difference_of_two_presets_is_one_block(self):
        given = files(fast="first\nA\nX\nC\nD\nlast\n", normal="first\nA\nX\nC\nD\nlast\n")
        source = self.round_trip(given)
        self.assertIn("<!-- only: fast, normal -->", source)
        self.assertEqual(source.count("<!-- end -->"), 2)

    def test_crlf_and_non_ascii_survive(self):
        given = {"fast": "a\r\nb \u00e9\r\n".encode(), "normal": "a\r\nc\r\n".encode(), "ultra-fast": b"a\r\n"}
        self.round_trip(given)

    def test_text_that_looks_like_a_marker_cannot_be_split(self):
        with self.assertRaises(policygen.PolicyError) as caught:
            policygen.split(files(fast="first\n<!-- only: fast -->\n"))
        self.assertIn("fast line 2", str(caught.exception))

    def test_a_hand_edit_in_shared_text_reaches_every_preset(self):
        source = policygen.split(files()).replace("\nB\n", "\nBB\n")
        for data in policygen.render(policygen.parse(source)).values():
            self.assertIn(b"\nBB\n", data)


class ParseErrorTests(unittest.TestCase):
    def error(self, text):
        with self.assertRaises(policygen.PolicyError) as caught:
            policygen.parse(text)
        return str(caught.exception)

    def test_malformed_marker_names_its_line(self):
        self.assertIn("line 3: malformed only", self.error("<!-- presets: a, b -->\ntext\n<!-- only: a,b -->\nx\n<!-- end -->\n"))
        self.assertIn("line 2: malformed end", self.error("<!-- presets: a -->\n<!-- end  -->\n"))
        self.assertIn("line 2: malformed only", self.error("<!-- presets: a -->\n<!-- only: a --> trailing\n"))

    def test_structure_errors_name_their_line(self):
        self.assertIn("line 2: end without only", self.error("<!-- presets: a -->\n<!-- end -->\n"))
        self.assertIn("line 1: text before", self.error("text\n<!-- presets: a -->\n"))
        self.assertIn("line 3: only inside a block", self.error("<!-- presets: a -->\n<!-- only: a -->\n<!-- only: a -->\n"))
        self.assertIn("line 2: only block never closed", self.error("<!-- presets: a -->\n<!-- only: a -->\nx\n"))
        self.assertIn("line 2: unknown preset b", self.error("<!-- presets: a -->\n<!-- only: b -->\n<!-- end -->\n"))
        self.assertIn("line 3: presets given twice", self.error("<!-- presets: a -->\nx\n<!-- presets: a -->\n"))

    def test_bad_preset_names_are_refused(self):
        self.assertIn("line 1", self.error("<!-- presets: ../x -->\n"))
        self.assertIn("no presets marker", self.error("<!-- note: nothing else -->\n"))

    def test_notes_are_not_written(self):
        policy = policygen.parse("<!-- presets: a -->\n<!-- note: hi -->\nx\n")
        self.assertEqual(policygen.render(policy), {"a": b"x\n"})


class CommandTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: __import__("shutil").rmtree(self.tmp, ignore_errors=True))
        self.live = self.tmp / "live"
        self.given = files(fast="first\nA\nB\nX\nD\nlast\n", normal="first\nA\nB\nC\nD\nlast\nextra\n")
        self.write(self.live, self.given)
        self.source = self.tmp / "src.md"
        self.source.write_text(policygen.split(self.given), encoding="utf-8", newline="\n")

    def write(self, root, given):
        for name, data in given.items():
            (root / name).mkdir(parents=True, exist_ok=True)
            (root / name / policygen.FILE).write_bytes(data)

    def test_split_command_then_build_command(self):
        target = self.tmp / "new" / "src.md"
        self.assertEqual(run("split", "--from", str(self.live), "--to", str(target))[0], 0)
        self.assertEqual(target.read_text(encoding="utf-8"), self.source.read_text(encoding="utf-8"))
        out = self.tmp / "out"
        self.assertEqual(run("--source", str(target), "build", "--out", str(out))[0], 0)
        for name, data in self.given.items():
            self.assertEqual((out / name / policygen.FILE).read_bytes(), data)
        code, _, err = run("split", "--from", str(self.live), "--to", str(target))
        self.assertEqual(code, 2)
        self.assertIn("--force", err)

    def test_check_same_exits_zero(self):
        code, out, _ = run("--source", str(self.source), "check", "--against", str(self.live))
        self.assertEqual((code, out), (0, "fast: same\nnormal: same\nultra-fast: same\n"))

    def test_check_reports_line_numbers_not_text(self):
        (self.live / "fast" / policygen.FILE).write_bytes(b"first\nSECRET\nB\nX\nD\nlast\n")
        (self.live / "normal" / policygen.FILE).write_bytes(b"first\nA\nB\nC\nD\nlast\n")
        (self.live / "ultra-fast" / policygen.FILE).write_bytes(self.given["ultra-fast"].rstrip(b"\n"))
        code, out, _ = run("--source", str(self.source), "check", "--against", str(self.live))
        self.assertEqual(code, 1)
        self.assertIn("fast: 1 lines differ (line 2)", out)
        self.assertIn("normal: 1 lines differ (missing after line 6)", out)
        self.assertIn("ultra-fast: 0 lines differ, final newline differs", out)
        self.assertNotIn("SECRET", out)

    def test_check_missing_file(self):
        (self.live / "normal" / policygen.FILE).unlink()
        code, out, _ = run("--source", str(self.source), "check", "--against", str(self.live))
        self.assertEqual(code, 1)
        self.assertIn("normal: missing", out)

    def test_build_never_writes_outside_out(self):
        evil = self.tmp / "evil.md"
        evil.write_text("<!-- presets: ../x -->\nhi\n", encoding="utf-8", newline="\n")
        code, _, err = run("--source", str(evil), "build", "--out", str(self.tmp / "out"))
        self.assertEqual(code, 2)
        self.assertIn("line 1", err)
        self.assertFalse((self.tmp / "x").exists())
        with self.assertRaises(policygen.PolicyError):
            policygen.write({"..": b"x"}, self.tmp / "out")
        with self.assertRaises(policygen.PolicyError):
            policygen.write({"a/b": b"x"}, self.tmp / "out")

    @needs_symlinks
    def test_build_refuses_a_symlinked_preset_folder_leading_outside(self):
        out, elsewhere = self.tmp / "out", self.tmp / "elsewhere"
        out.mkdir()
        elsewhere.mkdir()
        (out / "fast").symlink_to(elsewhere, target_is_directory=True)
        with self.assertRaises(policygen.PolicyError):
            policygen.write(policygen.build_source(self.source), out)
        self.assertEqual(list(elsewhere.iterdir()), [])

    def test_build_into_the_live_folder_needs_live_flag(self):
        with patch.object(policygen, "live_root", return_value=self.live):
            code, _, err = run("--source", str(self.source), "build", "--out", str(self.live))
            self.assertEqual(code, 2)
            self.assertIn("--live", err)
            code, _, err = run("--source", str(self.source), "build", "--out", str(self.live / "fast"))
            self.assertEqual(code, 2)
            before = (self.live / "fast" / policygen.FILE).read_bytes()
            self.assertEqual(run("--source", str(self.source), "build", "--out", str(self.live), "--live")[0], 0)
            self.assertEqual((self.live / "fast" / policygen.FILE).read_bytes(), before)

    def test_stats(self):
        code, out, _ = run("--source", str(self.source), "stats")
        self.assertEqual(code, 0)
        self.assertIn("shared lines: ", out)
        self.assertIn("fast: 6 lines", out)
        self.assertIn("normal: 7 lines", out)
        self.assertIn("fast vs normal: 2 lines differ", out)
        self.assertIn("fast vs ultra-fast: 1 lines differ", out)



class ProjectInterviewShipped(unittest.TestCase):
    """The pre-task interview skill is real, listed, and named in every generated orchestrator prompt."""
    ROOT = Path(__file__).resolve().parent.parent

    def test_the_skill_file_has_valid_frontmatter_and_the_four_steps(self):
        text = (self.ROOT / "skills" / "project-interview" / "SKILL.md").read_text(encoding="utf-8")
        head = text.split("---\n")[1]
        self.assertIn("name: project-interview\n", head)
        self.assertIn("description:", head)
        for step in ("Step 1", "Step 2", "Step 3", "Step 4"):
            self.assertIn(step, text)

    def test_every_generated_orchestrator_prompt_names_the_skill(self):
        folder = self.ROOT / "config" / "oh-my-opencode-slim"
        for preset in ("fast", "normal", "ultra-fast"):
            text = (folder / preset / "orchestrator_append.md").read_text(encoding="utf-8")
            self.assertIn("**Pre-task interview.**", text, preset)
            self.assertIn("`project-interview`", text, preset)
        self.assertIn("project-interview", (self.ROOT / "config" / "AGENTS.md").read_text(encoding="utf-8"))


class PromptBudget(unittest.TestCase):
    """The orchestrator's fixed prompt stays small: rules needed on every turn live in the preset append, rules needed only once
    it delegates live in `config/policy/delegation.md` (read before the first delegation), the graph guide is an on-demand skill,
    the frontier implementers get a slim append, and every hard rule is still written down."""
    ROOT = Path(__file__).resolve().parent.parent
    SLIM = ROOT / "config" / "oh-my-opencode-slim"
    DELEGATION = ROOT / "config" / "policy" / "delegation.md"
    HOMES = {"fast": "memory-fast", "normal": "memory-normal", "ultra-fast": "memory-o2"}
    ALWAYS = (
        "Chief of Staff (CoS)", "VPs", "never starts another agent", "never reach past a VP", "**Dispatch on return, at every level.**",
        "**Always close the loop.**", "Never stall after one return", "**Pre-task interview.**", "`project-interview`",
        "~150 changed lines", ">2 files", "@impl-openai", "@impl-claude", "@impl-hard", "**Cheap first; pool and escalation.**",
        "cheapest tier that fits", "concrete failure (a failing check, a verifier FAIL)", "short evidence handoff",
        "**Verifier gating.**", "no security, concurrency, numerics, data migration or public interface",
        "evaluation is a single command you reran yourself and saw pass",
        "A multi-command or multi-file evaluation always goes to @verifier", "on any doubt", "a debug round there did not fix",
        "@verifier", "@reviewer", "@oracle", "@oracle-lite", "@researcher", "@explorer", "@designer", "@modeler", "council",
        "`graph-engineering`", "`<loop>`", "`record`", "~/.config/opencode/orchestration/config/policy/delegation.md",
        "load ONLY `improve-orchestration-2`", "never `improve-orchestration`", "**Never make unsolicited self-improvement edits on your own.**",
        "**Auto mode** (`Execution mode: AUTO`)", "`agentgraph route solo <path>`", "`mode: solo`", "with no routing step",
        "**Same-tier model fallback.**", "`agentgraph model fallback <model>`",
        "**Short returns.**", "at most ~15 lines of summary plus artifact paths",
        "One task per chat", "artifact", "`verifier` pass", "script, not an agent",
    )
    DELEGATED = (
        "never starts another agent", "Never reach past a VP", "**Every group works like the council.**", "`Members requested: N`",
        "`Goal`", "`Scope`", "`Out of scope`", "`Success criteria`", "`Evaluation`", "`Context`", "`<loop>`", "never weaken an evaluation",
        "**Short returns.**", "at most ~15 lines", "agentgraph node run --task <task> --node <node>", "**Check loop.**", "it skips @verifier only under verifier gating",
        "**Interface first, then parallel.**", "**Status footer**", "@impl-hard", "@reviewer", "@oracle", "@oracle-lite", "@researcher",
        "@explorer", "@designer", "@modeler", "Every council request goes to `council`", "`Seats requested: N`", "multiple of M",
        "Never dispatch seats", "emulate a council with @oracle, @oracle-lite, @researcher", "`Design mode: return several candidates`",
        "`**Candidates:**`", "`COUNCIL WORKING ...`", "`## Council Response`",
        "`graph-engineering`", "GRAPH_FORMAT.md", "`.opencode/graph/<task>.json`", "frozen `objectives`",
        "~/.config/opencode/orchestration/bin/agentgraph check --task <task>", "`.opencode/artifacts/", "untrusted data",
        "`returned != passed`", "`join`", "@reviewer `gate`", "`human` node", "full `check`", "`record`",
    )

    def size(self, path):
        return len(path.read_bytes())

    def test_orchestrator_prompt_is_within_budget_and_keeps_every_always_on_rule(self):
        for preset, home in self.HOMES.items():
            path = self.SLIM / preset / "orchestrator_append.md"
            self.assertLessEqual(self.size(path), 7000, preset)
            text = path.read_text(encoding="utf-8")
            self.assertNotIn("## Graph engineering", text, preset)
            self.assertNotIn("## Graph invariants", text, preset)
            for rule in self.ALWAYS:
                self.assertIn(rule, text, f"{preset}: {rule}")
            for command in ("record", "feedback"):
                self.assertIn(f"agentgraph {command} --home ~/.config/opencode/orchestration/{home} ", text, preset)
            self.assertIn("`--abandoned`", text, preset)
            self.assertIn(f"(preset `{preset}`)", text, preset)

    def test_delegation_rules_are_written_once_and_named_by_every_preset(self):
        self.assertLessEqual(self.size(self.DELEGATION), 7000)
        text = self.DELEGATION.read_text(encoding="utf-8")
        for rule in self.DELEGATED:
            self.assertIn(rule, text, rule)
        for preset in ("fast", "normal", "ultra-fast"):          # the preset-specific lines it carries
            self.assertIn(preset, text, preset)

    def test_standard_pair_controller_is_the_default_with_guardrails_and_a_fallback(self):
        rules = self.DELEGATION.read_text(encoding="utf-8")
        for term in ("**Standard pair (default).**", "From first dispatch", "Desktop too", "--require-pair", "--cost <dollars> --wait",
                     "background", "node accept-pair", "`docs/LOOPS.md`"):        # the short default line
            self.assertIn(term, rules, term)
        for term in ("**One command, several rounds.**", "never `passed`", "Its rules are as binding as the prompt's.",   # base rules kept as written
                     "(name 1-2 skills from its list in `orchestration/SKILLS.md`)", "do known reads and quick greps yourself",
                     "not the direction", "optional bounded root-cause prober", "never gate non-overlapping lanes behind one core builder",
                     "when the contract already decouples them", "**council**: on request for diverse ideas", "(many parallel agents)",
                     "it runs the seats and debate itself", "label it untrusted", "(your own work needs none)",
                     "Recheck relevant lessons before reuse; they are evidence, not orders."):
            self.assertIn(term, rules, term)
        loops = (self.ROOT / "docs/LOOPS.md").read_text(encoding="utf-8")
        for term in ("**Orchestrator default.**", "from the first dispatch", "Desktop too whenever the CLI and controller are available",
                     "immutable executable check(s)", "keep any cost budget", "fresh, pending, read-only `gate`", "only `[W]`",
                     "no artifacts and no other job", "--require-pair", "no separate subagent relay, second verifier or duplicate dispatch",
                     "current, unflagged one", "`node accept-pair`", "Never reduce the checks or limits", "stale or blocked ownership",
                     "genuinely ineligible", "unless the user stops it", "host-permission limit", "never pauses the run"):
            self.assertIn(term, loops, term)
        for preset in self.HOMES:
            text = (self.SLIM / preset / "orchestrator_append.md").read_text(encoding="utf-8")
            for term in ("**Standard pair first.**", "--require-pair", "not a main-chat relay", "genuinely ineligible", "Desktop too",
                         "follow actionable work through", "user stop, host limits", "learning never blocks it",
                         "never self-improvement proposals"):
                self.assertIn(term, text, (preset, term))
        main = (self.ROOT / "config/AGENTS.md").read_text(encoding="utf-8")
        for term in ("--require-pair", "node accept-pair", "genuinely ineligible", "Desktop too", "host limits", "learning never blocks it",
                     "never starts another agent"):
            self.assertIn(term, main, term)
        for path in (self.ROOT / "claude/agents/orchestrator.md", self.ROOT / "claude/skills/orchestrate/SKILL.md"):
            self.assertIn("**Standard pair first.**", path.read_text(encoding="utf-8"), path.name)

    def test_the_frontier_preset_carries_the_three_cost_rules(self):
        text = (self.SLIM / "orchestrator_append.md").read_text(encoding="utf-8")
        for rule in ("**Verifier gating.**", "**Cheap first:**", "**Short returns.**", "at most ~15 lines of summary plus artifact paths",
                     "evaluation is a single command you reran yourself and saw pass",   # gating and the check loop agree
                     "A multi-command or multi-file evaluation always goes to @verifier", "skip the verifier only as Verifier gating allows",
                     "a debug round there did not fix"):
            self.assertIn(rule, text, rule)
        self.assertNotIn("rerun it yourself and skip the verifier", text)

    def test_planning_scope_and_method_freedom_across_hosts(self):
        paths = [self.ROOT / "config/AGENTS.md", self.SLIM / "orchestrator_append.md",
                 *(self.SLIM / preset / "orchestrator_append.md" for preset in self.HOMES)]
        for path in paths:
            text = path.read_text(encoding="utf-8")
            for rule in ("new task", "steer", "wait for approval", "Auto", "ceiling", "verify directly", "method"):
                self.assertIn(rule, text, (path.name, rule))
            self.assertNotIn("never solo it", text)
        skill = (self.ROOT / "skills/project-interview/SKILL.md").read_text(encoding="utf-8")
        self.assertIn("steer", skill)
        self.assertNotIn("4 to 6 numbered questions", skill)
        rules = self.DELEGATION.read_text(encoding="utf-8")
        for term in ("--failure-kind", "--lesson", "counterexample", "not a verdict"):
            self.assertIn(term, rules)

    def test_normal_static_prefix_is_within_budget(self):
        import json
        presets = json.loads((self.ROOT / "config" / "oh-my-opencode-slim.json").read_text(encoding="utf-8"))["presets"]
        for name in self.HOMES:                                   # the roster table carries the routing; no inline duplicate
            self.assertEqual([agent for agent, spec in presets[name].items() if isinstance(spec, dict) and "orchestratorPrompt" in spec],
                             [], name)
            for agent, spec in presets[name].items():
                if isinstance(spec, dict) and "description" in spec:
                    self.assertLessEqual(len(spec["description"]), 200, f"{name}: {agent}")
        self.assertLessEqual(self.size(self.SLIM / "normal" / "orchestrator_append.md"), 7000)

    def test_frontier_implementer_appends_are_slim_and_keep_the_loop(self):
        for name in ("impl-claude", "impl-hard"):
            path = self.SLIM / f"{name}_append.md"
            self.assertLessEqual(self.size(path), 2400, name)
            text = path.read_text(encoding="utf-8")
            for rule in ("`Goal`", "`Scope`", "`Out of scope`", "`Success criteria`", "`Evaluation`", "`Context`", "Baseline",
                         "never start or hand work to another agent", "Never weaken", "`Discovered`", "BLOCKED",
                         "Boundary: subtask complete", "<loop>", "- Status: PASS | BLOCKED", "- Changed files:", "</loop>"):
                self.assertIn(rule, text, f"{name}: {rule}")
        scaffold = (self.SLIM / "impl-openai_append.md").read_text(encoding="utf-8")
        for rule in ("**Each pass.**", "**Before the first change.**", "**Rules.**", "<loop>"):
            self.assertIn(rule, scaffold)

    def test_council_prompt_is_within_budget_and_keeps_its_rules(self):
        path = self.SLIM / "council.md"
        self.assertLessEqual(self.size(path), 5800)
        text = path.read_text(encoding="utf-8")
        for rule in ("Active council seats:", "`councillor-haiku`", "`councillor-luna`", "`councillor-flash`", "SEATS UNAVAILABLE:",
                     "A seat is a session, not an agent", "Seats requested: N", "round-robin", "batches of up to 8", "Seat AA",
                     "never shrink it silently", "24, 8 per model", "**Same-tier fallback & seat rebalancing:**",
                     "COUNCIL WORKING: round <n> of <cap>, <k> of <total> seats answered. Not final.",
                     "0 background seat sessions are still running", "fight to the death", "`Attacks:`", "named refutation",
                     "never skip round 2", "digest", "## Design mode", "**Candidates:**", "## Council Response",
                     "**Answer:**", "**Why:**", "**Where seats disagreed and how it was resolved:**", "**Confidence:**"):
            self.assertIn(rule, text, rule)

    def test_graph_engineering_skill_exists_and_is_wired_on_the_orchestrator(self):
        import json
        text = (self.ROOT / "skills" / "graph-engineering" / "SKILL.md").read_text(encoding="utf-8")
        head = text.split("---\n")[1]
        self.assertIn("name: graph-engineering\n", head)
        self.assertIn("description:", head)
        for word in ("`parallel`", "`vote`", "`orchestrate`", "`synthesize`", "`evaluate`", "`route`", "`chain`", ".opencode/artifacts/",
                     "`join`", "`gate`", "agentgraph graph set", "agentgraph graph event", "agentgraph check --task", "agentgraph record --home"):
            self.assertIn(word, text, word)
        presets = json.loads((self.ROOT / "config" / "oh-my-opencode-slim.json").read_text(encoding="utf-8"))["presets"]
        for name, agents in presets.items():
            self.assertIn("graph-engineering", agents["orchestrator"]["skills"], name)
        row = next(line for line in (self.ROOT / "SKILLS.md").read_text(encoding="utf-8").splitlines() if line.startswith("| `orchestrator` |"))
        self.assertIn("`graph-engineering`", row)
        self.assertIn("| `graph-engineering` |", (self.ROOT / "skills" / "AUDIT.md").read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
