"""The pull request check runs the project's own gates, read-only, on Ubuntu."""
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = ROOT / ".github/workflows/check.yml"


class CheckWorkflowTest(unittest.TestCase):
    def setUp(self):
        self.assertTrue(WORKFLOW.is_file(), "missing .github/workflows/check.yml")
        self.text = WORKFLOW.read_text()

    def test_runs_on_pull_requests_and_main(self):
        self.assertRegex(self.text, r"(?m)^  pull_request:$")
        self.assertRegex(self.text, r"(?m)^  push:\n    branches: \[main\]$")
        # pull_request_target would run with a write token on untrusted code.
        self.assertNotIn("pull_request_target", self.text)

    def test_is_read_only_and_uses_no_secrets(self):
        self.assertRegex(self.text, r"(?m)^permissions:\n  contents: read$")
        self.assertEqual(self.text.count("permissions:"), 1, "no job widens the permissions")
        for forbidden in ("secrets", "id-token", "write", "environment:", "actions/cache", "upload-artifact",
                          "GITHUB_TOKEN", "github.token"):
            self.assertNotIn(forbidden, self.text)
        self.assertNotRegex(self.text, r"(?m)^\s+cache:", "no dependency cache another run could poison")
        self.assertIn("persist-credentials: false", self.text)

    def test_no_expression_is_expanded_inside_a_shell_step(self):
        # Pull request titles and branch names must never be pasted into a shell. An allowlist of the lines that
        # may hold an expression covers every run: style (plain, | and >) without parsing YAML.
        allowed = {"  group: check-${{ github.ref }}", "    name: test (${{ matrix.os }}, Python ${{ matrix.python }})",
                   "    runs-on: ${{ matrix.os }}", "          python-version: ${{ matrix.python }}"}
        for line in self.text.splitlines():
            if "${{" in line:
                self.assertIn(line, allowed)

    def test_every_action_is_pinned_to_a_commit(self):
        uses = re.findall(r"uses: (\S+)", self.text)
        self.assertTrue(uses)
        for ref in uses:
            self.assertRegex(ref, r"^[\w.-]+/[\w.-]+@[0-9a-f]{40}$", ref)

    def test_runs_both_ubuntu_checks_only(self):
        self.assertRegex(self.text, r"(?m)^        os: \[ubuntu-latest\]$")
        self.assertRegex(self.text, r'(?m)^        python: \["3\.11", "3\.x"\]$')
        self.assertIn("name: test (${{ matrix.os }}, Python ${{ matrix.python }})", self.text)
        self.assertIn("runs-on: ${{ matrix.os }}", self.text)
        self.assertIn("python-version: ${{ matrix.python }}", self.text)
        self.assertIn('node-version: "24"', self.text)
        self.assertNotIn("macos-latest", self.text)

    def test_runs_every_project_gate(self):
        for command in ('python3 -B scripts/validate.py', 'python3 -B -m unittest discover -s tests -t .',
                        'node --test --test-timeout=120000 "tests/**/*.test.js"', 'scripts/package.py --output',
                        'scripts/validate.py --root'):
            self.assertIn(command, self.text)


if __name__ == "__main__":
    unittest.main()
