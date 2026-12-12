"""Claude Code as a host: the executor (`agentgraph.claudecode`), host selection (`agentgraph.hosts`) and a loop and a blocks program run
end to end on a fake `claude` CLI that writes a transcript the way Claude Code does."""
import hashlib
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

from agentgraph import blocks, claudecode, hosts, looprun

from .winskip import posix_only

SID = "11111111-2222-4333-8444-555555555555"

FAKE = r'''#!{python}
import json, os, sys, time, uuid
args = sys.argv[1:]
log = os.environ.get("FAKE_CLAUDE_LOG")
if log:
    with open(log, "a") as f:
        f.write(json.dumps(args) + "\n")
mode = os.environ.get("FAKE_CLAUDE_MODE", "ok")
def value(flag):
    return args[args.index(flag) + 1] if flag in args else None
sid = value("--session-id") or value("--resume")
agent = value("--agent")
if agent and agent not in os.environ.get("FAKE_CLAUDE_AGENTS", agent).split(","):
    sys.stderr.write("--agent '%s' not found. Available agents: claude\n" % agent)
    sys.exit(1)
text = sys.stdin.read()
if mode == "hang":
    time.sleep(300)
root = os.path.join(os.environ["CLAUDE_CONFIG_DIR"], "projects", "-fake")
os.makedirs(root, exist_ok=True)
path = os.path.join(root, sid + ".jsonl")
if value("--resume") and not os.path.exists(path):
    print(json.dumps({"type": "result", "subtype": "error_during_execution", "is_error": True, "session_id": sid}))
    sys.exit(1)
total = 0.0
if os.path.exists(path):
    for line in open(path):
        row = json.loads(line)
        if row.get("type") == "cost-state":
            total = row["totalCostUSD"]
reply = os.environ.get("FAKE_CLAUDE_REPLY", "done")
if mode == "write":
    with open(os.environ["FAKE_CLAUDE_FILE"], "w") as f:
        f.write(os.environ["FAKE_CLAUDE_TEXT"])
cost = 0.25
mid = "msg_" + uuid.uuid4().hex[:8]
rows = [{"type": "user", "isSidechain": False, "uuid": str(uuid.uuid4()), "message": {"role": "user", "content": text}},
        {"type": "assistant", "isSidechain": False, "uuid": str(uuid.uuid4()),
         "message": {"id": mid, "role": "assistant", "stop_reason": "end_turn", "content": [{"type": "text", "text": reply}]}},
        {"type": "cost-state", "totalCostUSD": total + cost}]
if mode == "cut":
    rows = rows[:1] + [{"type": "assistant", "isSidechain": False, "uuid": str(uuid.uuid4()),
                        "message": {"id": mid, "role": "assistant", "stop_reason": "tool_use", "content": [{"type": "text", "text": "working"}]}}]
with open(path, "a") as f:
    for row in rows:
        f.write(json.dumps(row) + "\n")
print(json.dumps({"type": "system", "subtype": "init", "session_id": sid}))
print(json.dumps({"type": "assistant", "parent_tool_use_id": None, "uuid": "a1", "session_id": sid,
                  "message": {"id": mid, "content": [{"type": "text", "text": reply}]}}))
if mode == "error":
    print(json.dumps({"type": "result", "subtype": "error_during_execution", "is_error": True, "session_id": sid, "result": "boom"}))
    sys.exit(1)
print(json.dumps({"type": "result", "subtype": "success", "is_error": False, "session_id": sid, "result": reply,
                  "total_cost_usd": total + cost, "usage": {"input_tokens": 3, "output_tokens": 5, "cache_read_input_tokens": 7,
                  "cache_creation_input_tokens": 11, "output_tokens_details": {"thinking_tokens": 2}},
                  "subagent_stats": {"spawned": 0}}))
'''


def stream(*events) -> str:
    return "\n".join(json.dumps(e) for e in events) + "\n"


class ReadStream(unittest.TestCase):
    def test_origin_requires_a_tagged_result_and_consistent_assistant(self):
        result = {"type": "result", "session_id": SID, "subtype": "success", "result": "VERDICT: PASS"}
        assistant = {"type": "assistant", "session_id": SID, "uuid": "a", "message": {"id": "m", "content": []}}
        for case in ("own", "foreign", "untagged", "conflicting"):
            row = dict(assistant)
            if case == "foreign":
                row["session_id"] = "another"
            if case == "untagged":
                del row["session_id"]
            if case == "conflicting":
                row["message"] = dict(row["message"], session_id="another")
            with self.subTest(case=case):
                parsed = claudecode.read_stream(stream(row, result))
                self.assertEqual(parsed["final"], result["result"])  # ordinary readers are unchanged
                self.assertEqual(parsed.get("origin"), SID if case == "own" else None)

    def test_final_is_the_result_text_and_text_is_every_main_thread_message(self):
        out = stream({"type": "system", "subtype": "init", "session_id": SID},
                     {"type": "assistant", "parent_tool_use_id": None, "uuid": "1", "message": {"id": "m1", "content": [{"type": "text", "text": "a"}]}},
                     {"type": "assistant", "parent_tool_use_id": "toolu_x", "uuid": "2", "message": {"id": "s1", "content": [{"type": "text", "text": "sub"}]}},
                     {"type": "assistant", "parent_tool_use_id": None, "uuid": "3", "message": {"id": "m2", "content": [{"type": "text", "text": "VERDICT: PASS"}]}},
                     {"type": "result", "subtype": "success", "is_error": False, "result": "VERDICT: PASS"})
        got = claudecode.read_stream(out)
        self.assertEqual(got["text"], "aVERDICT: PASS")
        self.assertEqual(got["final"], "VERDICT: PASS")
        self.assertEqual(got["session"], SID)
        self.assertIsNone(got["error"])

    def test_no_result_event_keeps_the_last_message_and_an_error_result_is_an_error(self):
        out = stream({"type": "assistant", "parent_tool_use_id": None, "uuid": "1", "message": {"id": "m1", "content": [{"type": "text", "text": "VERDICT: PASS"}]}},
                     {"type": "assistant", "parent_tool_use_id": None, "uuid": "2", "message": {"id": "m2", "content": [{"type": "tool_use", "name": "Bash"}]}})
        self.assertEqual(claudecode.read_stream(out)["final"], "", "an earlier message's verdict never stands in for the last message")
        bad = claudecode.read_stream(stream({"type": "result", "subtype": "error_max_turns", "is_error": True}))
        self.assertTrue(bad["error"])

    def test_tokens_are_named_as_the_engine_names_them(self):
        tokens = claudecode.turn_tokens({"usage": {"input_tokens": 1, "output_tokens": 2, "cache_read_input_tokens": 3,
                                                   "cache_creation_input_tokens": 4, "output_tokens_details": {"thinking_tokens": 5}}})
        self.assertEqual(tokens, {"input": 1, "output": 2, "reasoning": 5, "cache_read": 3, "cache_write": 4})


class Command(unittest.TestCase):
    def setUp(self):
        self.exe = Path(tempfile.mkdtemp()) / "claude"
        self.exe.write_text("")
        self.addCleanup(lambda: self.exe.unlink())

    def make(self, **kw):
        return claudecode.ClaudeCodeExecutor(str(self.exe), plugin_dir=kw.pop("plugin_dir", "none"), env={}, **kw)

    def test_first_turn_opens_the_session_and_later_turns_resume_it(self):
        ex = self.make()
        first = ex.command("impl-openai", SID, True, "t", False)
        self.assertEqual(first[:4], [str(self.exe), "-p", "--output-format", "stream-json"])
        self.assertIn("--session-id", first)
        self.assertEqual(first[first.index("--permission-mode") + 1], "acceptEdits")
        self.assertEqual(first[first.index("--agent") + 1], "impl-openai")
        later = ex.command("impl-openai", SID, False, "t", True)
        self.assertEqual(later[later.index("--resume") + 1], SID)
        self.assertEqual(later[later.index("--permission-mode") + 1], "bypassPermissions", "allow_asks: nothing asks, everything runs")
        self.assertNotIn("--plugin-dir", later)

    def test_prefix_model_and_plugin_folder(self):
        ex = self.make(agent_prefix="agentgraph:", model="haiku", plugin_dir="/somewhere")
        cmd = ex.command("verifier", SID, True, "t", False)
        self.assertEqual(cmd[cmd.index("--agent") + 1], "agentgraph:verifier")
        self.assertEqual(cmd[cmd.index("--model") + 1], "haiku")
        self.assertEqual(cmd[cmd.index("--plugin-dir") + 1], str(Path("/somewhere").absolute()))
        self.assertEqual(claudecode.ClaudeCodeExecutor.from_spec(ex.spec()).spec(), ex.spec(), "a run record names the same executor again")

    def test_the_plugin_folder_defaults_to_this_checkout(self):
        ex = claudecode.ClaudeCodeExecutor(str(self.exe), env={})
        self.assertEqual(ex.plugin_dir, str(claudecode.REPO))

    def test_refusals(self):
        ex = self.make()
        with self.assertRaises(claudecode.ClaudeError):
            ex.command("impl-openai", "ses_abc", True, "t", False)
        with self.assertRaises(claudecode.ClaudeError):
            ex.command("bad name; rm", SID, True, "t", False)
        with self.assertRaises(claudecode.ClaudeError):
            self.make(permission_mode="yolo")
        with self.assertRaises(claudecode.ClaudeError):
            claudecode.ClaudeCodeExecutor("relative/claude", env={})
        self.assertTrue(claudecode.SESSION.fullmatch(ex.new_session()))


class Hosts(unittest.TestCase):
    def test_default_host(self):
        self.assertEqual(hosts.default_host({}), "opencode", "nothing changes for an OpenCode setup")
        self.assertEqual(hosts.default_host({"CLAUDECODE": "1"}), "claude")
        self.assertEqual(hosts.default_host({"CLAUDECODE": "1", "AGENTGRAPH_HOST": "opencode"}), "opencode")
        self.assertEqual(hosts.default_host({"AGENTGRAPH_HOST": "claude-code"}), "claude")
        with self.assertRaises(hosts.HostError):
            hosts.default_host({"AGENTGRAPH_HOST": "emacs"})

    def test_session_ids_come_from_the_executor(self):
        self.assertTrue(claudecode.SESSION.fullmatch(hosts.new_session(claudecode.ClaudeCodeExecutor.__new__(claudecode.ClaudeCodeExecutor))))
        self.assertTrue(hosts.new_session(looprun.ScriptedExecutor([])).startswith("ses_"))

    def test_make_executor_reads_a_claude_spec(self):
        exe = Path(tempfile.mkdtemp()) / "claude"
        exe.write_text("")
        ex = looprun.make_executor({"kind": "claude", "executable": str(exe), "model": "haiku", "plugin_dir": None})
        self.assertIsInstance(ex, claudecode.ClaudeCodeExecutor)
        self.assertEqual(ex.model, "haiku")
        with self.assertRaises(looprun.LoopError):
            looprun.make_executor({"kind": "claude", "executable": str(exe), "permission_mode": "yolo"})


class FakeClaude(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="agentgraph-claude-"))
        self.exe = self.tmp / "claude"
        self.exe.write_text(FAKE.replace("{python}", sys.executable))
        self.exe.chmod(0o755)
        self.config = self.tmp / "config"
        self.work = self.tmp / "work"
        self.work.mkdir()
        self.log = self.tmp / "argv.log"
        self.old = {k: os.environ.get(k) for k in ("FAKE_CLAUDE_MODE", "FAKE_CLAUDE_LOG", "FAKE_CLAUDE_REPLY", "FAKE_CLAUDE_AGENTS",
                                                   "FAKE_CLAUDE_FILE", "FAKE_CLAUDE_TEXT")}
        os.environ["FAKE_CLAUDE_LOG"] = str(self.log)
        self.addCleanup(self.restore)

    def restore(self):
        for key, value in self.old.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value

    def executor(self):
        return claudecode.ClaudeCodeExecutor(str(self.exe), config=str(self.config), plugin_dir="none")

    def turn(self, ex, session, first, message="do it", timeout=30, poll=lambda: False):
        return ex.attempt(agent="impl-openai", session=session, first=first, title="t", message=message, timeout=timeout,
                          env=ex.env(self.work), cwd=self.work, auto=False, poll=poll)

    def argv(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()]


@posix_only
class Attempt(FakeClaude):
    def test_a_turn_returns_its_reply_cost_and_tokens_and_a_second_turn_costs_only_its_own(self):
        ex = self.executor()
        sid = ex.new_session()
        os.environ["FAKE_CLAUDE_REPLY"] = "VERDICT: PASS"
        one = self.turn(ex, sid, True)
        self.assertEqual((one["outcome"], one["exit"], one["final"], one["cost"]), ("returned", 0, "VERDICT: PASS", 0.25))
        self.assertEqual(one["tokens"]["cache_write"], 11)
        two = self.turn(ex, sid, False, "again")
        self.assertEqual(two["cost"], 0.25, "the result's running total less what the first turn cost")
        self.assertIn("--resume", self.argv()[1])
        restarted = self.executor()  # a controller that was restarted reads what the session cost before from its transcript
        three = self.turn(restarted, sid, False, "third")
        self.assertEqual(three["cost"], 0.25)

    def test_an_agent_claude_code_does_not_know_is_an_agent_error_with_its_words(self):
        os.environ["FAKE_CLAUDE_AGENTS"] = "verifier"
        got = self.turn(self.executor(), self.executor().new_session(), True)
        self.assertEqual(got["outcome"], "agent_error")
        self.assertIn("not found", got["error"])

    def test_an_error_result_is_an_agent_error(self):
        os.environ["FAKE_CLAUDE_MODE"] = "error"
        got = self.turn(self.executor(), self.executor().new_session(), True)
        self.assertEqual(got["outcome"], "agent_error")
        self.assertIn("boom", got["error"])

    def test_a_resume_of_a_session_that_never_started_opens_it_instead(self):
        ex = self.executor()
        got = self.turn(ex, ex.new_session(), False)
        self.assertEqual(got["outcome"], "returned")
        self.assertIn("--session-id", self.argv()[0])

    def test_a_turn_over_its_time_is_stalled_and_a_cancel_is_cancelled(self):
        os.environ["FAKE_CLAUDE_MODE"] = "hang"
        ex = self.executor()
        started = time.monotonic()
        self.assertEqual(self.turn(ex, ex.new_session(), True, timeout=0.6)["outcome"], "stalled")
        self.assertEqual(self.turn(ex, ex.new_session(), True, poll=lambda: True)["outcome"], "cancelled")
        self.assertLess(time.monotonic() - started, 30)


@posix_only
class Reconcile(FakeClaude):
    def sha(self, text):
        return hashlib.sha256(text.encode("utf-8")).hexdigest()

    def test_a_session_with_no_transcript_was_not_sent(self):
        ex = self.executor()
        sid = ex.new_session()
        self.assertEqual(ex.mark(sid), 0)
        self.assertEqual(ex.reconcile(sid, self.sha("x"), users=0)["answer"], "not_sent")
        self.assertEqual(ex.reconcile(sid, self.sha("x"), users=None)["answer"], "unknown", "no count, no answer")

    def test_recovered_origin_requires_consistent_transcript_session_tags(self):
        ex = self.executor()
        sid = ex.new_session()
        self.turn(ex, sid, True, "first")
        path = claudecode.transcript_path(sid, self.config)
        rows = claudecode.read_rows(path)
        for case in ("untagged", "own", "duplicate", "foreign"):
            if case == "own":
                for row in rows:
                    row["sessionId"] = sid
            if case == "foreign":
                rows[1]["sessionId"] = "another"
            wire = stream(*rows)
            if case == "duplicate":
                wire = wire.replace('"sessionId":', '"sessionId": "another", "sessionId":', 1)
            path.write_text(wire)
            with self.subTest(case=case):
                result = ex.reconcile(sid, self.sha("first"), users=0)
                self.assertEqual(result["answer"], "finished")
                self.assertEqual(result.get("verified_origin"), case == "own")

    def test_a_finished_turn_is_read_back_from_the_transcript(self):
        ex = self.executor()
        sid = ex.new_session()
        self.turn(ex, sid, True, "first")
        users, last = ex.mark(sid), ex.last_user(sid)
        self.assertEqual(users, 1)
        os.environ["FAKE_CLAUDE_REPLY"] = "VERDICT: FAIL"
        self.turn(ex, sid, False, "second")
        got = ex.reconcile(sid, self.sha("second"), users=users, last_user=last)
        self.assertEqual((got["answer"], got["final"], got["cost"]), ("finished", "VERDICT: FAIL", 0.25))
        self.assertEqual(ex.reconcile(sid, self.sha("third"), users=2)["answer"], "not_sent")
        self.assertEqual(ex.reconcile(sid, self.sha("other"), users=users)["answer"], "unknown", "a prompt with other text")

    def test_a_turn_that_did_not_end_is_unknown(self):
        os.environ["FAKE_CLAUDE_MODE"] = "cut"
        ex = self.executor()
        sid = ex.new_session()
        self.turn(ex, sid, True, "first")
        got = ex.reconcile(sid, self.sha("first"), users=0)
        self.assertEqual(got["answer"], "unknown")
        self.assertIn("did not end", got["reason"])

    def test_tool_results_are_not_prompts(self):
        rows = [{"type": "user", "uuid": "a", "message": {"content": "go"}},
                {"type": "assistant", "message": {"content": [{"type": "tool_use"}]}},
                {"type": "user", "uuid": "b", "message": {"content": [{"type": "tool_result", "content": "x"}]}},
                {"type": "user", "uuid": "c", "isSidechain": True, "message": {"content": "sub"}},
                {"type": "user", "uuid": "d", "message": {"content": [{"type": "text", "text": "more"}]}}]
        self.assertEqual([p["text"] for p in claudecode.prompts(rows)], ["go", "more"])


@posix_only
class EndToEnd(FakeClaude):
    """A drawn loop and a blocks program, run by the real controllers, with every agent turn on the fake claude."""

    def structure(self):
        root = self.tmp / "structure"
        (root / "30-build").mkdir(parents=True)
        (root / "40-verify").mkdir(parents=True)
        (root / "30-build" / "impl-openai.md").write_text("Implements.\n")
        (root / "40-verify" / "verifier.md").write_text("Checks.\n")
        (root / "flows").mkdir()
        (root / "flows" / "work.md").write_text("path: impl-openai -> impl-openai\n\nworks until the check passes\n")
        return root

    def test_a_loop_passes_on_claude_code(self):
        root = self.structure()
        os.environ.update(FAKE_CLAUDE_MODE="write", FAKE_CLAUDE_FILE=str(self.work / "out.txt"), FAKE_CLAUDE_TEXT="ok")
        flow = looprun.read_flow_of(root, "work")
        self.assertEqual(flow[0], ["impl-openai", "impl-openai"])
        settings = {"goal": "write out.txt", "check": {"command": "test \"$(cat out.txt)\" = ok"}, "limits": {"attempts": 2}}
        run = looprun.start(self.work, "work", structure=root, wait=True, executor=self.executor(), settings=settings, supervisor=False)
        state = looprun.read_run(looprun.run_dir(self.work, run))
        self.assertEqual(state["status"], "passed", state.get("reason"))
        definition = looprun.read_definition(looprun.run_dir(self.work, run))
        self.assertEqual(definition["executor"]["kind"], "claude")
        self.assertTrue(claudecode.SESSION.fullmatch(state["attempts"][0]["steps"][0]["session"]), "a Claude Code session id is a UUID")

    def test_a_blocks_program_with_a_judge_passes_on_claude_code(self):
        root = self.structure()
        os.environ.update(FAKE_CLAUDE_MODE="write", FAKE_CLAUDE_FILE=str(self.work / "out.txt"), FAKE_CLAUDE_TEXT="ok",
                          FAKE_CLAUDE_REPLY="looks right\nVERDICT: PASS")
        program = {"check": {"command": "test -f out.txt"}, "repeat": {"attempts": 1, "until": "check"},
                   "body": [{"kind": "agent", "agent": "impl-openai", "task": "{goal}"},
                            {"kind": "agent", "agent": "verifier", "verdict": True, "session": "fresh", "task": "judge it"}]}
        run = blocks.start(self.work, "work", structure=root, goal="write out.txt", wait=True, executor=self.executor(), program=program)
        state = blocks.read_run(blocks.run_dir(self.work, run))
        self.assertEqual(state["status"], "passed", state.get("reason"))
        agents = [args[args.index("--agent") + 1] for args in self.argv()]
        self.assertEqual(agents, ["impl-openai", "verifier"])


class Guards(unittest.TestCase):
    """The review's follow-ups: a run is never started from inside a turn, an agent Claude Code has no file for is refused at start,
    and OpenCode-only options are refused with --host claude."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="agentgraph-guards-"))
        self.exe = self.tmp / "claude"
        self.exe.write_text("")
        root = self.tmp / "structure"
        for group, name in (("10-council", "council"), ("30-build", "impl-openai")):
            (root / group).mkdir(parents=True)
            (root / group / f"{name}.md").write_text("x\n")
        (root / "flows").mkdir()
        (root / "flows" / "council.md").write_text("path: council -> council\n\nasks\n")
        (root / "flows" / "work.md").write_text("path: impl-openai -> impl-openai\n\nworks\n")
        self.root = root
        self.work = self.tmp / "work"
        self.work.mkdir()

    def executor(self):
        return claudecode.ClaudeCodeExecutor(str(self.exe), plugin_dir="none", env={})

    def test_a_turn_carries_the_mark_and_no_run_starts_under_it(self):
        self.assertEqual(self.executor().env(self.work)[hosts.TURN_ENV], "1")
        settings = {"goal": "g", "check": {"command": "true"}, "limits": {"attempts": 1}}
        os.environ[hosts.TURN_ENV] = "1"
        try:
            with self.assertRaises(looprun.LoopError):
                looprun.start(self.work, "work", structure=self.root, executor=self.executor(), settings=settings, supervisor=False)
            with self.assertRaises(looprun.LoopError):
                blocks.start(self.work, "work", structure=self.root, goal="g", executor=self.executor(),
                             program={"body": [{"kind": "agent", "agent": "impl-openai", "task": "t"}], "repeat": {"attempts": 1, "until": "body"}})
        finally:
            os.environ.pop(hosts.TURN_ENV, None)
        self.assertEqual(looprun.list_runs(self.work), [], "nothing was written")

    def test_the_council_is_refused_at_start_as_an_invalid_run(self):
        settings = {"goal": "g", "check": {"command": "true"}, "limits": {"attempts": 1}}
        run = looprun.start(self.work, "council", structure=self.root, executor=self.executor(), settings=settings, supervisor=False)
        state = looprun.read_run(looprun.run_dir(self.work, run))
        self.assertEqual(state["status"], "invalid")
        self.assertIn("council", state["reason"])
        program = {"body": [{"kind": "agent", "agent": "council", "task": "t"}], "repeat": {"attempts": 1, "until": "body"}}
        brun = blocks.start(self.work, "council", structure=self.root, goal="g", executor=self.executor(), program=program)
        self.assertEqual(blocks.read_run(blocks.run_dir(self.work, brun))["status"], "invalid")
        self.assertEqual(blocks.tree_agents({"body": [{"kind": "parallel", "lanes": [[{"kind": "agent", "agent": "a"}]]}]}), ["a"])

    def test_scratch_and_db_are_refused_for_claude(self):
        with self.assertRaises(hosts.HostError):
            hosts.executor_for("claude", executable=str(self.exe), db="x.db")


if __name__ == "__main__":
    unittest.main()
