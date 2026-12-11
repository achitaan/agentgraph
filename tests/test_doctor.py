"""agentgraph.doctor: the preflight check. Every test runs on scratch folders and a scratch SQLite file; the real
config folder and data store are never named, and no model is ever asked (the ping check gets a fake starter)."""
import ast
import contextlib
import io
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from agentgraph import doctor, installer, sources
from tests.launch import bare_env, home_env
from tests.winskip import needs_symlinks

ROOT = Path(__file__).resolve().parent.parent
SECRET = "sk-TEST-SECRET-7f3a91-never-printed"
PRESET = {"preset": "main", "presets": {"main": {
    "orchestrator": {"model": "openai/gpt-6.2-sol", "variant": "high"},
    "fixer": {"model": "openai/gpt-6.2-sol", "variant": "low"},
    "explorer": {"model": "anthropic/claude-haiku-5-5"},
}, "other": {"x": {"model": "google/gemini-4-neon"}}}}


def make_db(path, drop=(), only=None):
    """A store with every table and column of doctor.SCHEMA, minus what `drop` names (`table` or `table.column`)."""
    conn = sqlite3.connect(str(path))
    for table, rules in doctor.SCHEMA.items():
        if table in drop:
            continue
        columns = [c for c in rules["columns"] + rules["optional_columns"] if f"{table}.{c}" not in drop]
        conn.execute(f"CREATE TABLE {table} ({', '.join(columns)})")
    conn.commit()
    conn.close()
    return path


class Scratch(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name).resolve()
        self.config = self.tmp / "config"
        self.config.mkdir()
        self.home = self.tmp / "home"
        self.home.mkdir()
        self.db = make_db(self.tmp / "store.db")

    def ctx(self, **extra):
        values = dict(db=self.db, env={}, home=self.home, err=io.StringIO(), plugin_status=lambda folder: [
            {"plugin": "rollover-plugin", "file": "opencode.json", "registered": True}])
        values.update(extra)
        return doctor.Context(self.config, **values)

    def run_main(self, *argv, **extra):
        out, err = io.StringIO(), io.StringIO()
        base = ["--config-dir", str(self.config), "--db", str(self.db)]
        extra.setdefault("env", {})
        extra.setdefault("home", self.home)
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = doctor.main(base + list(argv), **extra)
        return code, out.getvalue(), err.getvalue()

    def tree(self):
        """Every file under the scratch root with its size and mtime, to prove nothing was written."""
        found = {}
        for folder, _, names in os.walk(self.tmp):
            for name in names:
                path = Path(folder) / name
                info = path.stat()
                found[str(path)] = (info.st_size, info.st_mtime_ns)
        return found


# ---- the table and the queries cannot drift ---------------------------------------------------------------------

PLACE = "__placeholder__"
SQL_WORDS = set("""select from where and or not in is null as join on order by desc asc limit offset group union all case when then
else end exists distinct like cast integer real text typeof pragma table_info indexed key value""".split())
FUNCTIONS = set("""json_extract json_valid json_each json_type coalesce max min sum count length substr instr""".split())
ALIASES = set("m p s c i r mid tc ord item bench archived hint".split())
OTHER_TABLES = {"sqlite_master", "json_each", "session", PLACE}  # sqlite's own, a table function, a legacy name sidechat tries
NOT_COLUMNS = {"name", "table", "x"}  # sqlite_master's columns and a format placeholder


def declared():
    tables = set(doctor.SCHEMA)
    columns = set()
    for rules in doctor.SCHEMA.values():
        columns |= set(rules["columns"]) | set(rules["optional_columns"])
    return tables, columns


def sql_strings(path):
    """Every string in the module that looks like SQL; the pieces of an f-string are joined around a placeholder."""
    found = []
    for node in ast.walk(ast.parse(Path(path).read_text(encoding="utf-8"))):
        if isinstance(node, ast.JoinedStr):
            text = "".join(v.value if isinstance(v, ast.Constant) else f" {PLACE} " for v in node.values)
        elif isinstance(node, ast.Constant) and isinstance(node.value, str):
            text = node.value
        else:
            continue
        if re.search(r"\b(SELECT|PRAGMA table_info)\b", text) and re.search(r"\b(FROM|JOIN|table_info)\b", text):
            found.append(text)
    return found


def unknown_names(sql_text):
    """(tables, columns) a piece of SQL names that doctor.SCHEMA does not list (and are not SQL itself)."""
    tables, columns = declared()
    text = re.sub(r"'[^']*'", " ", sql_text)
    text = re.sub(r"\{[^}]*\}|\?\d*|\$[\w.]+", " ", text)
    bad_tables = {name for name in re.findall(r"\b(?:FROM|JOIN)\s+([A-Za-z_]\w*)", text, re.I)
                  if name not in tables and name not in OTHER_TABLES}
    pragma = re.findall(r"PRAGMA table_info\((\w+)\)", sql_text)
    bad_tables |= {name for name in pragma if name not in tables}
    known = SQL_WORDS | FUNCTIONS | ALIASES | NOT_COLUMNS | tables | columns | OTHER_TABLES | {w.lower() for w in re.findall(r"\b[A-Z]{2,}\b", text)}
    words = {word.lower() for word in re.findall(r"[A-Za-z_]\w*", text)}
    return bad_tables, {word for word in words - known if not re.fullmatch(r"x|pragma|table_info", word)}


class SchemaDrift(unittest.TestCase):
    def test_every_query_names_only_listed_tables_and_columns(self):
        """A query in sources.py (or any module) that names a table or column SCHEMA lacks fails here."""
        problems = []
        for path in sorted((ROOT / "agentgraph").glob("*.py")):
            if path.name == "doctor.py":
                continue
            for text in sql_strings(path):
                tables, columns = unknown_names(text)
                if tables or columns:
                    problems.append(f"{path.name}: {sorted(tables | columns)} in {' '.join(text.split())[:90]!r}")
        self.assertEqual(problems, [], "add the table or column to doctor.SCHEMA (or, for SQL words and aliases, to the lists in this test)")

    def test_sources_is_scanned(self):
        self.assertTrue(sql_strings(ROOT / "agentgraph" / "sources.py"), "the scan finds the queries in sources.py")

    def test_the_scan_catches_a_new_table_and_a_new_column(self):
        self.assertEqual(unknown_names("SELECT id FROM brand_new_table WHERE id = ?")[0], {"brand_new_table"})
        self.assertEqual(unknown_names("SELECT brand_new_col FROM session_v2 WHERE id = ?")[1], {"brand_new_col"})
        self.assertEqual(unknown_names("SELECT m.fresh FROM session_message AS m JOIN session_part AS p ON p.message_id = m.id")[1], {"fresh"})
        self.assertEqual(unknown_names("SELECT id, cost FROM session_v2 WHERE parent_id IS NULL ORDER BY time_updated"), (set(), set()))

    def test_the_column_lists_the_modules_build_are_covered(self):
        _, columns = declared()
        from agentgraph import harvest
        named = set(sources._COLUMNS.replace("\n", " ").split(", ")) | set(sources._CACHE_COLUMNS) | set(harvest._SESSION_COLUMNS)
        self.assertEqual({name.strip() for name in named} - columns, set())

    def test_the_main_session_read_works_on_a_store_with_exactly_the_listed_columns(self):
        """The list is enough for sources.py's own read: it runs on a store built from the list alone."""
        path = make_db(Path(tempfile.mkdtemp()) / "only.db")
        try:
            conn = sqlite3.connect(str(path))
            conn.execute("INSERT INTO session_v2 (id, cost, time_created, time_updated) VALUES ('ses_a', 1.5, 1, 2)")
            conn.commit()
            conn.close()
            self.assertEqual([s.id for s in sources._read_sessions(path)], ["ses_a"])
        finally:
            for item in path.parent.iterdir():
                item.unlink()
            path.parent.rmdir()


# ---- the checks ---------------------------------------------------------------------------------------------------

class Python(Scratch):
    def test_current_python_is_ok_and_an_old_one_fails(self):
        self.assertEqual(doctor.check_python(self.ctx())[0], doctor.OK if sys.version_info >= (3, 11) else doctor.FAIL)
        with mock.patch.object(sys, "version_info", (3, 10, 4, "final", 0)):
            status, detail, fix = doctor.check_python(self.ctx())
        self.assertEqual(status, doctor.FAIL)
        self.assertIn("3.10.4", detail)
        self.assertIn("3.11", fix)


class Data(Scratch):
    def test_complete_store_is_ok(self):
        status, detail, fix = doctor.check_data(self.ctx())
        self.assertEqual((status, fix), (doctor.OK, None), detail)

    def test_missing_store_is_a_warning(self):
        status, detail, fix = doctor.check_data(self.ctx(db=self.tmp / "none.db"))
        self.assertEqual(status, doctor.WARN)
        self.assertIn("OpenCode", fix)

    def test_missing_table_and_column_fail_and_are_named(self):
        make = make_db(self.tmp / "b.db", drop=("session_message", "session_v2.model"))
        status, detail, fix = doctor.check_data(self.ctx(db=make))
        self.assertEqual(status, doctor.FAIL)
        self.assertIn("session_message", detail)
        self.assertIn("session_v2.model", detail)

    def test_an_older_store_without_the_optional_table_is_still_ok(self):
        older = make_db(self.tmp / "o.db", drop=("session_part", "session_inbox", "session_v2.tokens_cache_read"))
        status, detail, _ = doctor.check_data(self.ctx(db=older))
        self.assertEqual(status, doctor.OK, detail)
        self.assertIn("older store", detail)

    def test_an_optional_table_with_a_missing_column_fails(self):
        broken = make_db(self.tmp / "p.db", drop=("session_part.ordinal",))
        status, detail, _ = doctor.check_data(self.ctx(db=broken))
        self.assertEqual(status, doctor.FAIL)
        self.assertIn("session_part.ordinal", detail)

    def test_not_a_database_fails_without_quoting_it(self):
        junk = self.tmp / "junk.db"
        junk.write_text("this is " + SECRET + " not sqlite" * 40, encoding="utf-8")
        status, detail, fix = doctor.check_data(self.ctx(db=junk))
        self.assertEqual(status, doctor.FAIL)
        self.assertNotIn(SECRET, detail + fix)

    def test_opened_read_only_and_not_changed(self):
        before = self.db.read_bytes()
        conn = sqlite3.connect(str(self.db))
        conn.execute("PRAGMA journal_mode = WAL")  # the shape of a live store
        conn.close()
        before = self.db.read_bytes()
        doctor.check_data(self.ctx())
        self.assertEqual(self.db.read_bytes(), before)

    def test_a_locked_writer_does_not_stop_the_check_or_take_a_lock(self):
        writer = sqlite3.connect(str(self.db), isolation_level=None)
        writer.execute("BEGIN IMMEDIATE")
        try:
            started = time.monotonic()
            status, _, _ = doctor.check_data(self.ctx())
            self.assertLess(time.monotonic() - started, 5)
            self.assertIn(status, (doctor.OK, doctor.WARN))
        finally:
            writer.execute("ROLLBACK")
            writer.close()

    def test_the_default_path_follows_the_toolkits_own_rule(self):
        with mock.patch.dict(os.environ, {"XDG_DATA_HOME": str(self.tmp / "xdg")}):
            self.assertEqual(doctor.data_store_path(self.ctx(db=None)), self.tmp / "xdg" / "opencode" / "opencode.db")
        with mock.patch.dict(os.environ, {"XDG_DATA_HOME": ""}), mock.patch.object(sources, "DB_PATH", self.tmp / "own.db"):
            self.assertEqual(doctor.data_store_path(self.ctx(db=None)), self.tmp / "own.db")


class Plugins(Scratch):
    def test_all_registered_is_ok(self):
        rows = [{"plugin": f"p{n}-plugin", "file": "opencode.json", "registered": True} for n in range(6)]
        status, detail, fix = doctor.check_plugins(self.ctx(plugin_status=lambda folder: rows))
        self.assertEqual((status, fix), (doctor.OK, None))
        self.assertIn("6", detail)

    def test_missing_and_problem_plugins_warn_and_are_named(self):
        rows = [{"plugin": "rollover-plugin", "file": "opencode.json", "registered": True},
                {"plugin": "tui-plugin", "file": "cli.json", "registered": False},
                {"plugin": "mode-plugin", "file": "opencode.json", "registered": True, "problem": "the file is not valid JSON"}]
        status, detail, fix = doctor.check_plugins(self.ctx(plugin_status=lambda folder: rows))
        self.assertEqual(status, doctor.WARN)
        self.assertIn("2 of 3", detail)
        self.assertIn("tui-plugin", detail)
        self.assertIn("not valid JSON", detail)
        self.assertIn("PLUGINS.md", fix)

    def test_the_function_is_given_the_config_folder(self):
        seen = []
        doctor.check_plugins(self.ctx(plugin_status=lambda folder: seen.append(folder) or []))
        self.assertEqual(seen, [self.config])

    def test_missing_function_is_skipped_with_a_reason(self):
        ctx = self.ctx(plugin_status=None)
        with mock.patch.object(installer, "plugin_status", None, create=True):
            status, detail, _ = doctor.check_plugins(ctx)
        self.assertEqual(status, doctor.SKIPPED)
        self.assertIn("plugin_status", detail)
        if hasattr(installer, "plugin_status"):  # absent for real, not only set to None
            saved = installer.plugin_status
            del installer.plugin_status
            try:
                self.assertEqual(doctor.check_plugins(ctx)[0], doctor.SKIPPED)
            finally:
                installer.plugin_status = saved

    def test_a_function_that_raises_is_that_checks_failure_only(self):
        def boom(folder):
            raise RuntimeError(SECRET)
        found = doctor.guarded("plugins", doctor.check_plugins, self.ctx(plugin_status=boom))
        self.assertEqual((found.status, found.detail), (doctor.FAIL, doctor.CRASHED))
        self.assertNotIn(SECRET, json.dumps(found.as_dict()))


class Unmerged(Scratch):
    def test_none_is_ok(self):
        self.assertEqual(doctor.check_unmerged(self.ctx())[0], doctor.OK)

    def test_files_are_counted_and_the_first_few_named(self):
        for name in ("AGENTS.md", "commands/flow.md", "skills/a/SKILL.md", "oh-my-opencode-slim.json"):
            path = self.config / (name + ".toolkit-new")
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("x", encoding="utf-8")
        status, detail, fix = doctor.check_unmerged(self.ctx())
        self.assertEqual(status, doctor.WARN)
        self.assertIn("4", detail)
        self.assertIn("AGENTS.md.toolkit-new", detail)
        self.assertIn("1 more", detail)
        self.assertIn("delete", fix)

    def test_backups_are_not_counted(self):
        path = self.config / "backups" / "old" / "AGENTS.md.toolkit-new"
        path.parent.mkdir(parents=True)
        path.write_text("x", encoding="utf-8")
        self.assertEqual(doctor.check_unmerged(self.ctx())[0], doctor.OK)

    def test_no_config_folder_is_skipped(self):
        found = doctor.check_unmerged(self.ctx_for(self.tmp / "nope"))
        self.assertEqual(found[0], doctor.SKIPPED)

    def ctx_for(self, folder):
        ctx = self.ctx()
        ctx.config_dir = folder
        return ctx


class Links(Scratch):
    def test_plain_folders_are_ok(self):
        (self.config / "skills" / "a").mkdir(parents=True)
        (self.config / "skills" / "a" / "SKILL.md").write_text("x", encoding="utf-8")
        self.assertEqual(doctor.check_links(self.ctx())[0], doctor.OK)

    @needs_symlinks
    def test_a_link_in_an_installed_folder_fails_and_is_named(self):
        (self.tmp / "elsewhere").mkdir()
        (self.config / "skills").mkdir()
        os.symlink(self.tmp / "elsewhere", self.config / "skills" / "linked")
        os.symlink(self.tmp / "elsewhere", self.config / "commands")
        status, detail, fix = doctor.check_links(self.ctx())
        self.assertEqual(status, doctor.FAIL)
        self.assertIn("commands", detail)
        self.assertIn("skills/linked", detail)
        self.assertIn("real folder", fix)

    @needs_symlinks
    def test_the_config_folder_itself_may_be_a_link(self):
        real = self.tmp / "real"
        real.mkdir()
        link = self.tmp / "link"
        os.symlink(real, link)
        ctx = self.ctx()
        ctx.config_dir = link
        self.assertEqual(doctor.check_links(ctx)[0], doctor.OK)

    def test_a_junction_counts_through_the_installers_own_rule(self):
        (self.config / "skills").mkdir()
        with mock.patch.object(installer, "is_link", lambda path: Path(path).name == "skills"):
            status, detail, _ = doctor.check_links(self.ctx())
        self.assertEqual(status, doctor.FAIL)
        self.assertIn("skills", detail)


class Personal(Scratch):
    def test_missing_folder_warns_with_the_command(self):
        status, detail, fix = doctor.check_personal(self.ctx())
        self.assertEqual(status, doctor.WARN)
        self.assertIn("agentgraph.paths init", fix)

    def test_default_and_env_folders_are_ok(self):
        (self.home / ".config" / "opencode" / "agentgraph-personal").mkdir(parents=True)
        self.assertEqual(doctor.check_personal(self.ctx())[0], doctor.OK)
        mine = self.tmp / "mine"
        mine.mkdir()
        status, detail, _ = doctor.check_personal(self.ctx(env={"AGENTGRAPH_PERSONAL": str(mine)}))
        self.assertEqual(status, doctor.OK)
        self.assertIn("AGENTGRAPH_PERSONAL", detail)

    def test_env_naming_no_folder_is_a_warning(self):
        status, _, _ = doctor.check_personal(self.ctx(env={"AGENTGRAPH_PERSONAL": str(self.tmp / "absent")}))
        self.assertEqual(status, doctor.WARN)


# ---- the model ping ---------------------------------------------------------------------------------------------

class Ping(Scratch):
    def setUp(self):
        super().setUp()
        (self.config / installer.PRESET_FILE).write_text(json.dumps(PRESET), encoding="utf-8")

    def starter(self, results, calls=None):
        def start(model, timeout):
            if calls is not None:
                calls.append((model, timeout))
            value = results.get(model, {"code": 0, "answered": True, "error": None, "stderr": ""})
            if isinstance(value, Exception):
                raise value
            return value
        return start

    def test_without_ping_nothing_is_asked(self):
        calls = []
        status, detail, fix = doctor.check_models(self.ctx(starter=self.starter({}, calls)))
        self.assertEqual(status, doctor.SKIPPED)
        self.assertEqual(calls, [])
        self.assertIn("--ping", fix)

    def test_each_distinct_model_is_asked_once_without_its_variant(self):
        calls = []
        ctx = self.ctx(ping=True, starter=self.starter({}, calls))
        status, detail, fix = doctor.check_models(ctx)
        self.assertEqual(status, doctor.OK, detail)
        self.assertEqual([model for model, _ in calls], ["openai/gpt-6.2-sol", "anthropic/claude-haiku-5-5"])
        self.assertIn("2 of 2", detail)

    def test_the_active_preset_is_the_one_asked(self):
        with mock.patch("agentgraph.setups.show_preset", return_value={"effective": "other"}):
            self.assertEqual(doctor.preset_models(self.config), ["google/gemini-4-neon"])

    def test_an_unreachable_model_fails_and_names_a_same_tier_replacement(self):
        results = {"openai/gpt-6.2-sol": {"code": 1, "answered": False, "error": "429 too many requests " + SECRET, "stderr": ""}}
        status, detail, fix = doctor.check_models(self.ctx(ping=True, starter=self.starter(results)))
        self.assertEqual(status, doctor.FAIL)
        self.assertIn("openai/gpt-6.2-sol is not reachable (rate_limit)", detail)
        self.assertIn("same-tier replacement anthropic/claude-opus-5-5", detail)
        self.assertIn("1 of 2 answered", detail)
        self.assertNotIn(SECRET, detail + fix)

    def test_another_error_is_told_apart_from_an_unreachable_model(self):
        results = {"anthropic/claude-haiku-5-5": {"code": 2, "answered": False, "error": "syntax error in prompt", "stderr": ""}}
        status, detail, _ = doctor.check_models(self.ctx(ping=True, starter=self.starter(results)))
        self.assertEqual(status, doctor.FAIL)
        self.assertIn("another error (exit 2)", detail)
        self.assertNotIn("replacement", detail)

    def test_a_timeout_a_start_error_and_a_bad_id_each_fail_that_model_only(self):
        preset = {"preset": "p", "presets": {"p": {"a": {"model": "openai/gpt-6.2-sol"}, "b": {"model": "anthropic/claude-haiku-5-5"},
                                                 "c": {"model": "google/gemini-3.5-flash"}, "d": {"model": "nonsense"}, "e": {"model": "alsobad"}}}}
        (self.config / installer.PRESET_FILE).write_text(json.dumps(preset), encoding="utf-8")
        results = {"openai/gpt-6.2-sol": {"code": None, "answered": False, "error": None, "stderr": ""},
                   "anthropic/claude-haiku-5-5": OSError(SECRET)}
        status, detail, _ = doctor.check_models(self.ctx(ping=True, ping_timeout=7, starter=self.starter(results)))
        self.assertEqual(status, doctor.FAIL)
        self.assertIn("1 of 5 answered", detail)
        self.assertIn("gave no answer in 7 s", detail)
        self.assertIn("could not be started", detail)
        self.assertIn("1 more failed", detail)
        self.assertNotIn(SECRET, detail)

    def test_each_model_gets_the_per_model_timeout_and_the_total_cap_stops_the_rest(self):
        calls = []

        def slow(model, timeout):
            calls.append((model, timeout))
            time.sleep(0.01)
            return {"code": 0, "answered": True, "error": None, "stderr": ""}
        status, detail, fix = doctor.check_models(self.ctx(ping=True, ping_timeout=30, ping_total=30, starter=slow))
        self.assertEqual(len(calls), 2)
        self.assertTrue(all(29 < timeout <= 30 for _, timeout in calls), calls)
        with mock.patch.object(time, "monotonic", side_effect=[0, 0, 50, 50]):
            status, detail, fix = doctor.check_models(self.ctx(ping=True, ping_timeout=30, ping_total=30, starter=slow))
        self.assertEqual(status, doctor.WARN)
        self.assertIn("1 not asked", detail)
        self.assertIn("--ping-total", fix)

    def test_without_the_tool_less_agent_nothing_is_asked_and_it_is_said(self):
        ctx = self.ctx(ping=True, executable=str(Path(sys.executable)))
        with mock.patch("agentgraph.sidechat.agent_installed", return_value=None):
            status, detail, fix = doctor.check_models(ctx)
        self.assertEqual(status, doctor.WARN)
        self.assertIn("side-chat", detail)
        self.assertIn("sidechat install", fix)

    def test_without_the_cli_nothing_is_asked_and_it_is_said(self):
        status, detail, fix = doctor.check_models(self.ctx(ping=True, executable=str(self.tmp / "no-such-cli")))
        self.assertEqual(status, doctor.WARN)
        self.assertIn("OPENCODE_CLI", fix)

    def test_no_preset_file_is_skipped(self):
        (self.config / installer.PRESET_FILE).unlink()
        self.assertEqual(doctor.check_models(self.ctx(ping=True, starter=self.starter({})))[0], doctor.SKIPPED)

    def test_the_default_starter_runs_the_side_chat_command_on_the_standalone_route(self):
        (self.config / "agents").mkdir()
        (self.config / "agents" / "side-chat.md").write_text("x", encoding="utf-8")
        exe = self.tmp / "opencode-fake"
        exe.write_text("x", encoding="utf-8")
        seen = {}

        def fake_run(cmd, message, cwd, timeout, on_proc=None):
            seen.update(cmd=cmd, message=message, cwd=cwd, timeout=timeout)
            return 0, {"text": ["ok"], "error": None}, ""
        with mock.patch("agentgraph.sidechat._run", fake_run):
            start = doctor.default_starter(self.ctx(executable=str(exe)))
            result = start("openai/gpt-6.2-sol", 12)
        self.assertEqual(result, {"code": 0, "answered": True, "error": None, "stderr": ""})
        cmd = seen["cmd"]
        self.assertEqual(cmd[:3], [str(exe), "run", "--standalone"])
        self.assertEqual(cmd[cmd.index("--agent") + 1], "side-chat")
        self.assertEqual(cmd[cmd.index("--model") + 1], "openai/gpt-6.2-sol")
        self.assertEqual(seen["timeout"], 12)
        self.assertEqual(Path(seen["cwd"]), self.config)


# ---- the output -----------------------------------------------------------------------------------------------------

class Output(Scratch):
    def test_table_has_one_line_per_check_and_a_count_line(self):
        code, out, err = self.run_main()
        lines = out.strip().splitlines()
        self.assertEqual(len(lines), len(doctor.CHECKS) + 1)
        self.assertRegex(lines[-1], r"^\d+ ok, \d+ warn, \d+ fail, \d+ skipped$")
        for (name, _), line in zip(doctor.CHECKS, lines):
            self.assertIn(name, line)
        self.assertTrue(all(ord(ch) < 128 for ch in out))

    def test_json_is_one_document_of_the_documented_shape(self):
        code, out, err = self.run_main("--json")
        document = json.loads(out)  # raises unless stdout is exactly one document
        self.assertEqual(set(document), {"version", "ok", "counts", "checks"})
        self.assertEqual(document["version"], 1)
        self.assertEqual(set(document["counts"]), {"ok", "warn", "fail", "skipped"})
        self.assertEqual([c["name"] for c in document["checks"]], [name for name, _ in doctor.CHECKS])
        for check in document["checks"]:
            self.assertEqual(set(check), {"name", "status", "detail", "fix"})
            self.assertIn(check["status"], doctor.STATUSES)
            self.assertEqual(check["fix"] is None, check["status"] == "ok")
        self.assertEqual(sum(document["counts"].values()), len(document["checks"]))
        self.assertEqual(document["ok"], document["counts"]["fail"] == 0)

    def test_exit_codes(self):
        self.assertEqual(self.run_main("--json")[0], 0)
        broken = make_db(self.tmp / "broken.db", drop=("session_v2.cost",))
        code, out, _ = self.run_main("--json", "--db", str(broken))
        self.assertEqual(code, 1)
        self.assertFalse(json.loads(out)["ok"])
        for bad in (["--nope"], ["--ping-timeout", "0"], ["--ping-total", "abc"], ["--config-dir"]):
            with self.subTest(bad=bad):
                err = io.StringIO()
                with contextlib.redirect_stderr(err), contextlib.redirect_stdout(io.StringIO()) as out:
                    self.assertEqual(doctor.main(bad), 2)
                self.assertEqual(out.getvalue(), "")
                self.assertTrue(err.getvalue())

    def test_progress_goes_to_stderr_only(self):
        (self.config / installer.PRESET_FILE).write_text(json.dumps(PRESET), encoding="utf-8")
        code, out, err = self.run_main("--json", "--ping", starter=lambda model, timeout: {"code": 0, "answered": True, "error": None, "stderr": ""})
        json.loads(out)
        self.assertIn("asking openai/gpt-6.2-sol", err)

    def test_a_secret_in_the_config_appears_in_neither_output(self):
        (self.config / "opencode.json").write_text(json.dumps({"provider": {"x": {"options": {"apiKey": SECRET, "headers": {"Authorization": "Bearer " + SECRET}}}},
                                                               "plugins": [{"package": "x", "options": {"token": SECRET}}]}), encoding="utf-8")
        (self.config / "cli.json").write_text('{"token": "%s"}' % SECRET, encoding="utf-8")
        preset = json.loads(json.dumps(PRESET))
        preset["apiKey"] = SECRET
        preset["presets"]["main"]["orchestrator"]["prompt"] = SECRET
        (self.config / installer.PRESET_FILE).write_text(json.dumps(preset), encoding="utf-8")
        (self.config / "AGENTS.md.toolkit-new").write_text(SECRET, encoding="utf-8")
        for argv in ((), ("--json",), ("--ping",), ("--json", "--ping")):
            with self.subTest(argv=argv):
                failing = {"openai/gpt-6.2-sol": {"code": 1, "answered": False, "error": "429 rate limit " + SECRET, "stderr": SECRET}}
                code, out, err = self.run_main(*argv, starter=lambda model, timeout: failing.get(
                    model, {"code": 0, "answered": True, "error": None, "stderr": ""}))
                self.assertNotIn(SECRET, out)
                self.assertNotIn(SECRET, err)
                self.assertNotIn("Bearer", out + err)

    def test_it_writes_nothing(self):
        (self.config / installer.PRESET_FILE).write_text(json.dumps(PRESET), encoding="utf-8")
        (self.config / "AGENTS.md.toolkit-new").write_text("x", encoding="utf-8")
        before = self.tree()
        listing_before = sorted(os.listdir(self.tmp))
        self.run_main()
        self.run_main("--json", "--ping", starter=lambda model, timeout: {"code": 0, "answered": True, "error": None, "stderr": ""})
        self.assertEqual(self.tree(), before)
        self.assertEqual(sorted(os.listdir(self.tmp)), listing_before)

    def test_the_default_config_folder_follows_the_installers_rule(self):
        code, out, _ = self.run_main("--json", env={"OPENCODE_CONFIG_DIR": str(self.tmp / "viaenv")})
        # --config-dir given in run_main wins; without it the environment decides
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            doctor.main(["--json", "--db", str(self.db)], env={"OPENCODE_CONFIG_DIR": str(self.tmp / "viaenv")}, home=self.home)
        document = json.loads(out.getvalue())
        self.assertEqual(next(c for c in document["checks"] if c["name"] == "unmerged-updates")["status"], "skipped")


# ---- one broken check never stops the others ------------------------------------------------------------------------

class Guard(Scratch):
    def test_an_exception_becomes_that_checks_failure_and_the_rest_still_run(self):
        def boom(ctx):
            raise ValueError(SECRET)
        checks = (("first", boom), ("second", lambda ctx: (doctor.OK, "fine", None)))
        found = doctor.run_checks(self.ctx(), checks)
        self.assertEqual([(c.name, c.status) for c in found], [("first", doctor.FAIL), ("second", doctor.OK)])
        self.assertEqual(found[0].detail, doctor.CRASHED)
        self.assertNotIn(SECRET, json.dumps(doctor.document(found)))

    def test_a_check_that_does_not_finish_is_a_failure_and_does_not_hang_the_run(self):
        release = __import__("threading").Event()
        self.addCleanup(release.set)
        started = time.monotonic()
        found = doctor.guarded("stuck", lambda ctx: release.wait(30) and (doctor.OK, "late", None), self.ctx(), limit=0.2)
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual((found.status, found.detail), (doctor.FAIL, doctor.HUNG))

    def test_a_wrong_answer_shape_is_a_failure(self):
        for bad in (None, "ok", ("nonsense", "x", None), (doctor.OK, "x")):
            with self.subTest(bad=bad):
                self.assertEqual(doctor.guarded("x", lambda ctx, bad=bad: bad, self.ctx()).status, doctor.FAIL)

    def test_a_crash_inside_main_still_prints_every_check(self):
        with mock.patch.object(doctor, "check_links", side_effect=OSError(SECRET)), \
                mock.patch.object(doctor, "CHECKS", tuple((n, getattr(doctor, f.__name__)) for n, f in doctor.CHECKS)):
            code, out, err = self.run_main("--json")
        document = json.loads(out)
        self.assertEqual(code, 1)
        self.assertEqual(len(document["checks"]), len(doctor.CHECKS))
        self.assertEqual(next(c for c in document["checks"] if c["name"] == "links")["status"], "fail")
        self.assertNotIn(SECRET, out + err)


# ---- the command line, as a user runs it ------------------------------------------------------------------------------

class CommandLine(Scratch):
    def run_module(self, *argv):
        env = bare_env(**home_env(self.home))
        env["PYTHONPATH"] = str(ROOT)
        return subprocess.run([sys.executable, "-m", "agentgraph.doctor", *argv], capture_output=True, text=True, env=env,
                              cwd=str(self.tmp), timeout=120)

    def test_module_entry_point_exits_0_1_and_2(self):
        ok = self.run_module("--config-dir", str(self.config), "--db", str(self.db), "--json")
        self.assertEqual(ok.returncode, 0, ok.stderr)
        json.loads(ok.stdout)
        broken = make_db(self.tmp / "broken.db", drop=("session_message",))
        failed = self.run_module("--config-dir", str(self.config), "--db", str(broken), "--json")
        self.assertEqual(failed.returncode, 1, failed.stderr)
        self.assertFalse(json.loads(failed.stdout)["ok"])
        usage = self.run_module("--bogus")
        self.assertEqual((usage.returncode, usage.stdout), (2, ""))


if __name__ == "__main__":
    unittest.main()
