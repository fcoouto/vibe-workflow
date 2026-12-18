"""Exercise the read-only workspace check with injected probes, never the network."""
import contextlib
import http.client
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "skills/vibe-prepare-my-workspace/scripts/check.py"


def load():
    spec = importlib.util.spec_from_file_location("workspace_check", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class VersionTest(unittest.TestCase):
    def setUp(self):
        self.check = load()

    def test_parse_version_takes_the_numeric_prefix(self):
        parse = self.check.parse_version
        self.assertEqual(parse("v1.2.3"), (1, 2, 3))
        self.assertEqual(parse("rtk 1.1.0"), (1, 1, 0))
        self.assertEqual(parse("git version 2.39.5 (Apple Git-154)"), (2, 39, 5))
        self.assertEqual(parse("1.0.0-rc1"), (1, 0, 0))
        with self.assertRaises(ValueError):
            parse("none")

    def test_compare_pads_and_orders_numerically(self):
        compare = self.check.compare
        self.assertEqual(compare("1.2", "1.2.0"), 0)
        self.assertEqual(compare("1.10.0", "1.9.9"), 1)
        self.assertEqual(compare("1.9.9", "1.10.0"), -1)

    def test_prerelease_sorts_below_its_release(self):
        compare = self.check.compare
        self.assertEqual(compare("1.0.0-rc1", "1.0.0"), -1)
        self.assertEqual(compare("1.0.0", "1.0.0-rc1"), 1)
        self.assertEqual(compare("1.0.0-rc1", "1.0.0-rc2"), 0)
        self.assertEqual(compare("git version 2.39.5 (Apple Git-154)", "2.39.5"), 0)

    def test_exit_code_prefers_action_over_unknown(self):
        code = self.check.exit_code
        self.assertEqual(code(["ready"]), 0)
        self.assertEqual(code(["ready", "unknown"]), 2)
        self.assertEqual(code(["outdated", "unknown"]), 1)
        self.assertEqual(code(["missing"]), 1)
        self.assertEqual(code(["not-supported", "ready"]), 0)

    def test_worst_state_precedence(self):
        self.assertEqual(self.check.worst(["ready", "unknown", "missing", "outdated"]), "missing")
        self.assertEqual(self.check.worst(["ready", "unknown"]), "unknown")


class LocalTest(unittest.TestCase):
    def setUp(self):
        self.check = load()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.config_dir = self.home / ".config/opencode"
        self.config_dir.mkdir(parents=True)

    def write_config(self, text):
        path = self.config_dir / "opencode.jsonc"
        path.write_text(text)
        return path

    def test_read_config_keeps_urls_and_drops_comments(self):
        path = self.write_config(
            '{\n  // line comment\n  "url": "https://x.test/a", /* block */\n'
            '  "list": ["a", "b",],\n}\n')
        self.assertEqual(self.check.read_config(path), {"url": "https://x.test/a", "list": ["a", "b"]})

    def test_read_config_rejects_garbage_and_missing_files(self):
        with self.assertRaises(ValueError):
            self.check.read_config(self.write_config("not json"))
        with self.assertRaises(ValueError):
            self.check.read_config(self.home / "absent.json")

    def test_plugin_matches_both_keys_and_option_pairs(self):
        present = self.check.integration_present
        config = {"plugin": ["legacy-tool"], "plugins": ["superpowers@git+https://x.test/s.git", ["ponytail", {"a": 1}]]}
        for match in ("legacy-tool", "superpowers", "ponytail"):
            self.assertTrue(present({"kind": "plugin", "match": match}, config, self.home)[0], match)
        self.assertFalse(present({"kind": "plugin", "match": "absent"}, config, self.home)[0])

    def test_mcp_file_and_skill_presence(self):
        present = self.check.integration_present
        self.assertTrue(present({"kind": "mcp", "name": "context7"}, {"mcp": {"servers": {"context7": {}}}}, self.home)[0])
        self.assertTrue(present({"kind": "mcp", "name": "context7"}, {"mcp": {"context7": {}}}, self.home)[0])
        self.assertFalse(present({"kind": "mcp", "name": "context7"}, {}, self.home)[0])
        (self.config_dir / "plugins").mkdir()
        (self.config_dir / "plugins/rtk.ts").write_text("//")
        self.assertTrue(present({"kind": "file", "path": "plugins/rtk.ts"}, {}, self.home)[0])
        self.assertFalse(present({"kind": "file", "path": "plugins/none.ts"}, {}, self.home)[0])
        (self.config_dir / "skills/impeccable").mkdir(parents=True)
        self.assertFalse(present({"kind": "skill", "name": "impeccable"}, {}, self.home)[0], "an empty folder is no skill")
        (self.config_dir / "skills/impeccable/SKILL.md").write_text("---\nname: impeccable\n---\n")
        self.assertTrue(present({"kind": "skill", "name": "impeccable"}, {}, self.home)[0])

    def test_a_skill_needs_a_regular_skill_file(self):
        present = self.check.integration_present
        spec = {"kind": "skill", "name": "sharp-edges", "version_from": "frontmatter"}
        skills = self.config_dir / "skills"
        skills.mkdir()
        (skills / "sharp-edges").write_text("a plain file, not a skill folder\n")
        self.assertEqual(present(spec, {}, self.home), (False, None))
        (skills / "sharp-edges").unlink()
        (skills / "sharp-edges/SKILL.md").mkdir(parents=True)
        self.assertEqual(present(spec, {}, self.home), (False, None))

    def test_incomplete_opencode_folder_falls_back_to_a_valid_shared_copy(self):
        (self.config_dir / "skills/sharp-edges/references").mkdir(parents=True)
        shared = self.home / ".agents/skills/sharp-edges"
        shared.mkdir(parents=True)
        (shared / "SKILL.md").write_text("---\nname: sharp-edges\nversion: 1.2.0\n---\n")
        spec = {"kind": "skill", "name": "sharp-edges", "version_from": "frontmatter"}
        self.assertEqual(self.check.integration_present(spec, {}, self.home), (True, "1.2.0"))

    def test_symlinked_skill_is_present_and_dangling_is_missing(self):
        present = self.check.integration_present
        target = self.home / "agents/caveman"
        target.mkdir(parents=True)
        (target / "SKILL.md").write_text("---\nname: caveman\n---\n")
        skills = self.config_dir / "skills"
        skills.mkdir()
        os.symlink(target, skills / "caveman")
        os.symlink(self.home / "agents/gone", skills / "dangling")
        self.assertTrue(present({"kind": "skill", "name": "caveman"}, {}, self.home)[0])
        self.assertFalse(present({"kind": "skill", "name": "dangling"}, {}, self.home)[0])

    def test_version_from_reads_cache_package_json(self):
        cache = self.home / ".cache/opencode/npm/pkg@latest/1"
        cache.mkdir(parents=True)
        (cache / "package.json").write_text(json.dumps({"version": "2.3.4"}))
        spec = {"kind": "plugin", "match": "pkg", "version_from": "pkg@latest/*/package.json"}
        self.assertEqual(self.check.integration_present(spec, {"plugins": ["pkg"]}, self.home), (True, "2.3.4"))

    def test_no_version_source_returns_none(self):
        spec = {"kind": "plugin", "match": "pkg"}
        self.assertEqual(self.check.integration_present(spec, {"plugins": ["pkg"]}, self.home), (True, None))

    def test_skill_version_from_frontmatter(self):
        skill = self.config_dir / "skills/impeccable"
        skill.mkdir(parents=True)
        (skill / "SKILL.md").write_text("---\nname: impeccable\nversion: 4.10.0\n---\nbody version: 9.9.9\n")
        spec = {"kind": "skill", "name": "impeccable", "version_from": "frontmatter"}
        self.assertEqual(self.check.integration_present(spec, {}, self.home), (True, "4.10.0"))

    def test_skill_in_the_shared_folder_is_present(self):
        present = self.check.integration_present
        spec = {"kind": "skill", "name": "differential-review", "version_from": "frontmatter"}
        self.assertEqual(present(spec, {}, self.home), (False, None))
        shared = self.home / ".agents/skills/differential-review"
        shared.mkdir(parents=True)
        (shared / "SKILL.md").write_text("---\nname: differential-review\nversion: 1.2.0\n---\n")
        self.assertEqual(present(spec, {}, self.home), (True, "1.2.0"))
        self.assertTrue(present({"kind": "skill", "name": "differential-review"}, {}, self.home)[0])

    def test_skill_version_prefers_the_opencode_folder_over_the_shared_one(self):
        for folder, version in ((self.home / ".agents/skills/impeccable", "1.0.0"),
                                (self.config_dir / "skills/impeccable", "4.10.0")):
            folder.mkdir(parents=True)
            (folder / "SKILL.md").write_text(f"---\nname: impeccable\nversion: {version}\n---\n")
        spec = {"kind": "skill", "name": "impeccable", "version_from": "frontmatter"}
        self.assertEqual(self.check.integration_present(spec, {}, self.home), (True, "4.10.0"))

    def test_dangling_opencode_link_falls_back_to_the_shared_folder(self):
        skills = self.config_dir / "skills"
        skills.mkdir()
        os.symlink(self.home / "gone", skills / "sharp-edges")
        spec = {"kind": "skill", "name": "sharp-edges"}
        self.assertFalse(self.check.integration_present(spec, {}, self.home)[0])
        (self.home / ".agents/skills/sharp-edges").mkdir(parents=True)
        self.assertFalse(self.check.integration_present(spec, {}, self.home)[0])
        (self.home / ".agents/skills/sharp-edges/SKILL.md").write_text("---\nname: sharp-edges\n---\n")
        self.assertTrue(self.check.integration_present(spec, {}, self.home)[0])


class UpstreamTest(unittest.TestCase):
    def setUp(self):
        self.check = load()
        self.urls = []

    def fetch(self, body):
        def fetch(url):
            self.urls.append(url)
            if isinstance(body, Exception):
                raise body
            return body
        return fetch

    def test_npm_url_and_version(self):
        latest = self.check.latest_version({"type": "npm", "package": "@scope/tool"}, self.fetch('{"version": "1.4.0"}'))
        self.assertEqual(latest, "1.4.0")
        self.assertEqual(self.urls, ["https://registry.npmjs.org/@scope%2Ftool/latest"])

    def test_github_release_tag(self):
        latest = self.check.latest_version({"type": "github", "repo": "o/r"}, self.fetch('{"tag_name": "v2.0.1"}'))
        self.assertEqual(latest, "v2.0.1")
        self.assertEqual(self.urls, ["https://api.github.com/repos/o/r/releases/latest"])

    def test_raw_takes_the_first_version(self):
        spec = {"type": "raw", "url": "https://raw.githubusercontent.com/o/r/main/package.json"}
        self.assertEqual(self.check.latest_version(spec, self.fetch('{"name": "x", "version": "3.1.2"}')), "3.1.2")

    def test_unlisted_host_is_refused_before_fetch(self):
        fetch = self.fetch("{}")
        for url in ("https://evil.test/x", "http://registry.npmjs.org/x", "https://registry.npmjs.org.evil.test/x"):
            with self.assertRaises(LookupError) as raised:
                self.check.latest_version({"type": "raw", "url": url}, fetch)
            self.assertEqual(str(raised.exception), "host_not_allowed")
        self.assertEqual(self.urls, [])

    def test_raw_without_a_version_key_is_a_bad_response(self):
        spec = {"type": "raw", "url": "https://raw.githubusercontent.com/o/r/main/package.json"}
        for body in ("<html>Error 404 page</html>", '{"engines": {"node": ">=18"}}'):
            with self.assertRaises(LookupError) as raised:
                self.check.latest_version(spec, self.fetch(body))
            self.assertEqual(str(raised.exception), "bad_response", body)
        self.assertEqual(self.check.latest_version(spec, self.fetch("v2.1.0\n")), "v2.1.0")

    def test_truncated_download_is_lookup_failed(self):
        with self.assertRaises(LookupError) as raised:
            self.check.latest_version({"type": "npm", "package": "x"}, self.fetch(http.client.IncompleteRead(b"")))
        self.assertEqual(str(raised.exception), "lookup_failed")

    def test_unknown_type_is_unsupported(self):
        with self.assertRaises(LookupError) as raised:
            self.check.latest_version({"type": "ftp"}, self.fetch("{}"))
        self.assertEqual(str(raised.exception), "unsupported_source")

    def test_fetch_error_is_lookup_failed(self):
        with self.assertRaises(LookupError) as raised:
            self.check.latest_version({"type": "npm", "package": "x"}, self.fetch(OSError("offline")))
        self.assertEqual(str(raised.exception), "lookup_failed")

    def test_bad_bodies_are_bad_response(self):
        for body in ("<html>rate limited</html>", "{}", '{"version": "latest"}', "[1]"):
            with self.assertRaises(LookupError) as raised:
                self.check.latest_version({"type": "npm", "package": "x"}, self.fetch(body))
            self.assertEqual(str(raised.exception), "bad_response", body)

    def test_redirect_to_unlisted_host_is_refused(self):
        import urllib.error
        import urllib.request
        handler = self.check.AllowedRedirects()
        request = urllib.request.Request("https://api.github.com/repos/o/r/releases/latest")
        with self.assertRaises(urllib.error.HTTPError) as raised:
            handler.redirect_request(request, io.BytesIO(), 302, "Found", {}, "https://evil.test/x")
        raised.exception.close()
        allowed = handler.redirect_request(request, None, 301, "Moved", {}, "https://api.github.com/repos/o/r2/releases/latest")
        self.assertEqual(allowed.full_url, "https://api.github.com/repos/o/r2/releases/latest")


class JudgeTest(unittest.TestCase):
    def setUp(self):
        self.check = load()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        (self.home / ".config/opencode/plugins").mkdir(parents=True)

    def env(self, commands=None, pages=None):
        def run(argv):
            answer = (commands or {})[argv[0]]
            if isinstance(answer, Exception):
                raise answer
            return answer

        def fetch(url):
            answer = (pages or {})[url]
            if isinstance(answer, Exception):
                raise answer
            return answer
        return self.check.Env(home=self.home, run=run, fetch=fetch)

    RTK = {"id": "rtk", "why": "Compact output.", "docs": "https://x.test",
           "machine": {"command": "rtk", "version_args": ["--version"]},
           "clients": {"opencode": {"kind": "file", "path": "plugins/rtk.ts"}},
           "upstream": {"type": "github", "repo": "rtk-ai/rtk"}}
    RTK_PAGE = "https://api.github.com/repos/rtk-ai/rtk/releases/latest"

    def hook(self):
        (self.home / ".config/opencode/plugins/rtk.ts").write_text("//")

    def test_rtk_binary_without_hook_is_missing(self):
        row = self.check.judge(self.RTK, {}, self.env({"rtk": "rtk 1.1.0"}, {self.RTK_PAGE: '{"tag_name": "v1.1.0"}'}))
        self.assertEqual((row["state"], row["reason"]), ("missing", "integration_missing"))

    def test_rtk_with_hook_and_current_version_is_ready(self):
        self.hook()
        row = self.check.judge(self.RTK, {}, self.env({"rtk": "rtk 1.1.0"}, {self.RTK_PAGE: '{"tag_name": "v1.1.0"}'}))
        self.assertEqual((row["state"], row["installed"], row["upstream"], row["reason"]), ("ready", "1.1.0", "1.1.0", None))
        self.assertEqual((row["id"], row["why"]), ("rtk", "Compact output."))

    def test_behind_upstream_is_outdated(self):
        self.hook()
        row = self.check.judge(self.RTK, {}, self.env({"rtk": "rtk 1.1.0"}, {self.RTK_PAGE: '{"tag_name": "v1.2.0"}'}))
        self.assertEqual((row["state"], row["upstream"], row["reason"]), ("outdated", "1.2.0", "behind_upstream"))

    def test_installed_prerelease_is_behind_its_release(self):
        self.hook()
        row = self.check.judge(self.RTK, {}, self.env({"rtk": "rtk 1.2.0-rc1"}, {self.RTK_PAGE: '{"tag_name": "v1.2.0"}'}))
        self.assertEqual((row["state"], row["installed"], row["reason"]), ("outdated", "1.2.0", "behind_upstream"))

    def test_lookup_failure_is_unknown_with_reason(self):
        self.hook()
        row = self.check.judge(self.RTK, {}, self.env({"rtk": "rtk 1.1.0"}, {self.RTK_PAGE: OSError("offline")}))
        self.assertEqual((row["state"], row["reason"]), ("unknown", "lookup_failed"))

    def test_absent_or_broken_command(self):
        for failure, state, reason in ((FileNotFoundError(), "missing", "command_not_found"),
                                       (TimeoutError(), "unknown", "command_failed"),
                                       ("no digits here", "unknown", "unreadable_version")):
            row = self.check.judge(self.RTK, {}, self.env({"rtk": failure}))
            self.assertEqual((row["state"], row["reason"]), (state, reason), failure)

    def test_minimum_only_tools_never_ask_upstream(self):
        git = {"id": "git", "why": "Branches.", "docs": "https://x.test",
               "machine": {"command": "git", "version_args": ["--version"]},
               "upstream": {"type": "minimum", "version": "2.30"}}
        apple = "git version 2.39.5 (Apple Git-154)"
        row = self.check.judge(git, {}, self.env({"git": apple}))
        self.assertEqual((row["state"], row["installed"], row["upstream"]), ("ready", "2.39.5", "2.30"))
        git["upstream"]["version"] = "2.40"
        row = self.check.judge(git, {}, self.env({"git": apple}))
        self.assertEqual((row["state"], row["reason"]), ("outdated", "below_minimum"))

    def test_hosted_presence_only_partner(self):
        context7 = {"id": "context7", "why": "Docs.", "docs": "https://x.test",
                    "clients": {"opencode": {"kind": "mcp", "name": "context7"}}, "upstream": {"type": "hosted"}}
        self.assertEqual(self.check.judge(context7, {"mcp": {"servers": {"context7": {}}}}, self.env())["state"], "ready")
        self.assertEqual(self.check.judge(context7, {}, self.env())["state"], "missing")

    def test_unreadable_config_is_unknown_not_missing(self):
        row = self.check.judge({**self.RTK, "machine": None}, None, self.env())
        self.assertEqual((row["state"], row["reason"]), ("unknown", "config_unreadable"))

    def test_no_comparable_local_version_and_no_source(self):
        plugin = {"id": "caveman", "why": "Terse.", "docs": "https://x.test",
                  "clients": {"opencode": {"kind": "plugin", "match": "caveman"}},
                  "upstream": {"type": "github", "repo": "o/caveman"}}
        row = self.check.judge(plugin, {"plugins": ["./plugins/caveman"]}, self.env())
        self.assertEqual((row["state"], row["reason"]), ("unknown", "no_comparable_version"))
        plugin["upstream"] = {"type": "none"}
        row = self.check.judge(plugin, {"plugins": ["./plugins/caveman"]}, self.env())
        self.assertEqual((row["state"], row["reason"]), ("unknown", "no_upstream_source"))


class MainTest(unittest.TestCase):
    def setUp(self):
        self.check = load()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.config_dir = self.home / ".config/opencode"
        self.partners = self.home / "partners.json"
        self.partners.write_text(json.dumps({"version": 1, "partners": [
            {"id": "superpowers", "why": "Skills.", "docs": "https://x.test",
             "clients": {"opencode": {"kind": "plugin", "match": "superpowers"}},
             "upstream": {"type": "hosted"}}]}))

    def run_main(self, *extra):
        env = self.check.Env(home=self.home, run=lambda argv: "", fetch=lambda url: "")
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = self.check.main(["--partners", str(self.partners), *extra], env)
        return code, out.getvalue()

    def test_main_prints_rows_and_exit_code(self):
        self.config_dir.mkdir(parents=True)
        (self.config_dir / "opencode.json").write_text('{"plugins": ["superpowers@git+https://x.test/s.git"]}')
        code, text = self.run_main("--json")
        report = json.loads(text)
        self.assertEqual((code, report["client"], [r["state"] for r in report["rows"]]), (0, "opencode", ["ready"]))
        self.assertIn("superpowers", self.run_main()[1])

    def test_no_config_file_means_integrations_missing(self):
        code, text = self.run_main("--json")
        self.assertEqual((code, json.loads(text)["rows"][0]["state"]), (1, "missing"))

    def test_both_config_files_are_read(self):
        self.config_dir.mkdir(parents=True)
        (self.config_dir / "opencode.json").write_text('{"plugins": ["other"]}')
        (self.config_dir / "opencode.jsonc").write_text('{"plugins": ["superpowers"], "mcp": {"servers": {"a": {}}}}')
        self.assertEqual(json.loads(self.run_main("--json")[1])["rows"][0]["state"], "ready")
        (self.config_dir / "opencode.json").write_text('{"mcp": {"servers": {"b": {}}}}')
        merged = self.check._load_config(self.home)
        self.assertEqual(sorted(merged["mcp"]["servers"]), ["a", "b"])
        self.assertEqual(merged["plugins"], ["superpowers"])

    def test_garbage_config_is_unknown(self):
        self.config_dir.mkdir(parents=True)
        (self.config_dir / "opencode.jsonc").write_text("not json")
        code, text = self.run_main("--json")
        self.assertEqual((code, json.loads(text)["rows"][0]["reason"]), (2, "config_unreadable"))

    def test_check_writes_nothing(self):
        self.config_dir.mkdir(parents=True)
        (self.config_dir / "opencode.json").write_text("{}")

        def snapshot():
            return sorted((str(p), p.stat().st_mtime_ns, p.is_dir() or p.stat().st_size) for p in self.home.rglob("*"))
        before = snapshot()
        self.run_main("--json")
        self.assertEqual(snapshot(), before)

    def test_shipped_partners_json_is_valid(self):
        shipped = json.loads((SCRIPT.parent.parent / "partners.json").read_text())
        ids = [p["id"] for p in shipped["partners"]]
        self.assertEqual(ids, ["superpowers", "ponytail", "caveman", "impeccable", "vercel-react-best-practices",
                               "creative-tim-ui", "opencode-agy-client", "context7", "rtk", "graphify-cli",
                               "graphify-skill", "git", "gh", "python"])
        for partner in shipped["partners"]:
            self.assertTrue(partner["why"] and partner["docs"].startswith("https://"), partner["id"])
            upstream = partner["upstream"]
            if upstream["type"] in ("npm", "github", "raw"):
                self.assertTrue(self.check.latest_version(upstream, lambda url: self.assertTrue(
                    self.check._allowed(url), url) or '{"version": "1", "tag_name": "1"}'))

    def test_frontend_pair_never_enters_user_scope_install_gate(self):
        skill_ids = {"impeccable", "vercel-react-best-practices"}
        shipped = json.loads((SCRIPT.parent.parent / "partners.json").read_text())
        partners = [p for p in shipped["partners"] if p["id"] in skill_ids]
        self.partners.write_text(json.dumps({"version": 1, "partners": partners}))
        env = self.check.Env(home=self.home, run=lambda argv: self.fail("unexpected command"),
                             fetch=lambda url: self.fail("unexpected network"))
        for globally_installed in (False, True):
            if globally_installed:
                for name in skill_ids:
                    folder = self.config_dir / "skills" / name
                    folder.mkdir(parents=True)
                    (folder / "SKILL.md").write_text(f"---\nname: {name}\n---\n")
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = self.check.main(["--partners", str(self.partners), "--json"], env)
            self.assertEqual(code, 0)
            self.assertEqual({(row["id"], row["state"], row["reason"]) for row in json.loads(out.getvalue())["rows"]},
                             {(name, "project_setup", "check_in_project") for name in skill_ids})

    def test_creative_tim_is_project_managed_even_when_installed_for_the_user(self):
        skill_id = "creative-tim-ui"
        shipped = json.loads((SCRIPT.parent.parent / "partners.json").read_text())
        partner = next((p for p in shipped["partners"] if p["id"] == skill_id), None)
        self.assertIsNotNone(partner, "Creative Tim is a workspace partner")
        self.assertEqual(partner["docs"], "https://skills.sh/creativetimofficial/ui/creative-tim-ui")
        self.partners.write_text(json.dumps({"version": 1, "partners": [partner]}))
        env = self.check.Env(home=self.home, run=lambda argv: self.fail("unexpected command"),
                             fetch=lambda url: self.fail("unexpected network"))
        for globally_installed in (False, True):
            if globally_installed:
                folder = self.config_dir / "skills" / skill_id
                folder.mkdir(parents=True)
                (folder / "SKILL.md").write_text("---\nname: creative-tim-ui\n---\n")
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = self.check.main(["--partners", str(self.partners), "--json"], env)
            row, = json.loads(out.getvalue())["rows"]
            self.assertEqual((code, row["id"], row["state"], row["reason"], row["optional"]),
                             (0, skill_id, "project_setup", "check_in_project", True))
        self.assertIn("project setup (optional)", self.run_main()[1])

    def test_shared_folder_alone_makes_a_skill_partner_ready(self):
        partner = {"id": "differential", "why": "Review.", "docs": "https://x.test",
                   "clients": {"opencode": {"kind": "skill", "name": "differential-review"}},
                   "upstream": {"type": "presence"}}
        env = self.check.Env(home=self.home, run=lambda argv: self.fail("unexpected command"),
                             fetch=lambda url: self.fail("unexpected network"))
        self.assertEqual(self.check.judge(partner, {}, env)["state"], "missing")
        shared = self.home / ".agents/skills/differential-review"
        shared.mkdir(parents=True)
        (shared / "SKILL.md").write_text("---\nname: differential-review\n---\n")
        self.assertEqual(self.check.judge(partner, {}, env)["state"], "ready")
        (self.home / ".config/opencode/skills/differential-review").mkdir(parents=True)
        self.assertEqual(self.check.judge(partner, {}, env)["state"], "ready")


class AgyClientTest(unittest.TestCase):
    def setUp(self):
        self.check = load()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.config_dir = self.home / ".config/opencode"
        self.config_dir.mkdir(parents=True)
        shipped = json.loads((SCRIPT.parent.parent / "partners.json").read_text())
        self.partner = next(p for p in shipped["partners"] if p["id"] == "opencode-agy-client")
        self.partners_file = self.home / "partners.json"
        self.partners_file.write_text(json.dumps({"version": 1, "partners": [self.partner]}))
        self.env = self.check.Env(home=self.home, run=lambda argv: self.fail("unexpected command"),
                                  fetch=lambda url: self.fail("unexpected network"))

    def config(self, plugins):
        (self.config_dir / "opencode.json").write_text(json.dumps({"plugin": plugins}))

    def cache(self, version):
        folder = (self.home / ".cache/opencode/npm" / f"opencode-agy-client@{version}/1797582260156"
                  / "node_modules/opencode-agy-client")
        folder.mkdir(parents=True)
        (folder / "package.json").write_text(json.dumps({"version": version}))

    def check_partner(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = self.check.main(["--partners", str(self.partners_file), "--json"], self.env)
        row, = json.loads(out.getvalue())["rows"]
        return code, row

    def test_agy_client_is_an_optional_partner(self):
        self.assertIs(self.partner.get("optional"), True)
        self.assertEqual(self.partner["docs"], "https://github.com/bukanpeneliti/opencode-agy-client")
        code, row = self.check_partner()
        self.assertEqual((code, row["state"], row["reason"], row["optional"]), (0, "missing", "integration_missing", True))
        self.assertEqual(row["add"], "opencode-agy-client")

    def test_present_plugin_reports_its_cached_version(self):
        self.config(["opencode-agy-client"])
        self.cache("0.9.1")
        code, row = self.check_partner()
        self.assertEqual((code, row["state"], row["installed"], row["upstream"], row["reason"]),
                         (0, "ready", "0.9.1", "0.9.0", None))
        self.assertNotIn("add", row)

    def test_pinned_version_below_the_floor_wins_over_the_cache(self):
        self.config(["opencode-agy-client@0.8.0"])
        self.cache("0.9.1")
        code, row = self.check_partner()
        self.assertEqual((code, row["state"], row["installed"], row["upstream"], row["reason"]),
                         (0, "outdated", "0.8.0", "0.9.0", "below_minimum"))

    def test_pin_at_the_floor_is_ready_without_a_cache(self):
        self.config([["opencode-agy-client@0.9.0", {"option": 1}]])
        code, row = self.check_partner()
        self.assertEqual((code, row["state"], row["installed"], row["reason"]), (0, "ready", "0.9.0", None))

    def test_present_without_a_readable_version_is_unknown_and_still_optional(self):
        self.config(["opencode-agy-client"])
        code, row = self.check_partner()
        self.assertEqual((code, row["state"], row["reason"], row["optional"]), (0, "unknown", "no_comparable_version", True))

    def test_check_prints_the_plugin_line_and_never_edits_config(self):
        path = self.config_dir / "opencode.json"
        path.write_text('{"plugin": []}')
        before = path.read_bytes()
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = self.check.main(["--partners", str(self.partners_file)], self.env)
        self.assertEqual(code, 0)
        self.assertIn('Add "opencode-agy-client" to the "plugin" list', out.getvalue())
        self.assertEqual(path.read_bytes(), before)

    def test_minimum_version_matches_the_plugin_floor(self):
        source = (ROOT / "src/agy-client.js").read_text()
        floor = re.search(r'export const MIN_VERSION = "([^"]+)"', source).group(1)
        self.assertEqual(self.partner["upstream"], {"type": "minimum", "version": floor})


if __name__ == "__main__":
    unittest.main()
