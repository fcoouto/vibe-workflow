"""Tripwire: the installed OpenCode must be the version the injection live check last verified.

Runs `opencode --version` only (no model call). When it fails, run the command in its message: the live check
proves agents still receive the injected notes and records the new version.
"""
import importlib.util
import os
import pwd
from pathlib import Path
import subprocess
import tempfile
import unittest
import unittest.mock

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("live_check", ROOT / "scripts" / "live_check.py")
live_check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(live_check)
MODELS = ["claude-agent/haiku"]


class OpenCodeVersionTest(unittest.TestCase):
    def test_installed_opencode_matches_the_live_verified_version(self):
        # The newest installed OpenCode, which can be Desktop's bundled CLI while an older one stays on PATH.
        # The suite redirects HOME, so look for Desktop's CLI under the account's real home (read-only).
        binaries = live_check.opencode_binaries(home=pwd.getpwuid(os.getuid()).pw_dir)
        if not binaries:
            self.skipTest("opencode is not installed")
        binary = live_check.newest_opencode(binaries, live_check.version_of)
        # An installed OpenCode whose version cannot be read fails below with its raw output.
        installed = live_check.version_of(binary or binaries[0])
        try:
            record = live_check.read_record(live_check.RECORD)
        except ValueError as error:
            self.fail(f"{error}; run `{live_check.INJECTION_COMMAND}`")
        problem = live_check.version_problem(installed, record)
        self.assertIsNone(problem, problem)

    def test_record_problems_fail_with_the_command(self):
        problem = live_check.version_problem("opencode v2.3.2\n", {"models": MODELS})
        self.assertIn(live_check.INJECTION_COMMAND, problem)

    def test_unparsable_version_fails_with_the_raw_output(self):
        problem = live_check.version_problem("garbage", {"version": "2.3.2", "models": MODELS})
        self.assertIn("garbage", problem)
        self.assertIn(live_check.INJECTION_COMMAND, problem)

    def test_a_different_version_names_both(self):
        problem = live_check.version_problem("opencode v2.4.0\n", {"version": "2.3.2", "models": MODELS})
        self.assertIn("2.4.0", problem)
        self.assertIn("2.3.2", problem)
        self.assertIsNone(live_check.version_problem("opencode v2.3.2\n", {"version": "2.3.2", "models": MODELS}))

    def test_binaries_include_desktop_bundled_clis(self):
        with tempfile.TemporaryDirectory() as home:
            support = Path(home, "Library", "Application Support")
            bundled = support / "rune-opencode.stable" / "cli" / "2.6.0-arm64-abc" / "opencode-cli"
            stale = support / "rune-opencode.stable" / "cli" / "2.5.9-arm64-def" / "opencode-cli"
            for cli in (bundled, stale):
                cli.parent.mkdir(parents=True)
                cli.write_text("")
            bundled.chmod(0o755)
            found = live_check.opencode_binaries(home=home, which=lambda name: "/usr/local/bin/opencode")
            self.assertEqual(found, ["/usr/local/bin/opencode", str(bundled)])
            self.assertEqual(live_check.opencode_binaries(home=home, which=lambda name: None), [str(bundled)])
            # A relative PATH hit and a linked bundle are not trusted.
            stale.unlink()
            stale.symlink_to(bundled)
            self.assertEqual(live_check.opencode_binaries(home=home, which=lambda name: "bin/opencode"), [str(bundled)])

    def test_version_of_a_binary_that_cannot_run_is_empty(self):
        self.assertEqual(live_check.version_of("/nonexistent/opencode"), "")

    def test_newest_opencode_picks_the_highest_version(self):
        versions = {"path": "opencode v2.3.2\n", "desktop": "opencode v2.10.0\n", "broken": "garbage", "same": "opencode v2.10.0"}
        self.assertEqual(live_check.newest_opencode(["path", "broken", "desktop", "same"], versions.get), "desktop")
        self.assertIsNone(live_check.newest_opencode(["broken"], versions.get))
        self.assertIsNone(live_check.newest_opencode([], versions.get))

    def test_live_calls_run_the_selected_binary(self):
        calls = []
        original = live_check.OPENCODE
        self.addCleanup(setattr, live_check, "OPENCODE", original)
        live_check.OPENCODE = "/apps/opencode-cli"
        with unittest.mock.patch.object(live_check.subprocess, "run",
                                        lambda argv, **kwargs: calls.append(argv) or subprocess.CompletedProcess(argv, 0, "")):
            live_check._run(["opencode", "--version"])
            live_check._run(["git", "status"])
        self.assertEqual(calls, [["/apps/opencode-cli", "--version"], ["git", "status"]])


if __name__ == "__main__":
    unittest.main()
