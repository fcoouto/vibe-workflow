"""The release workflow keeps npm and GitHub releases in step, without stored npm credentials."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import textwrap
import unittest

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = ROOT / ".github/workflows/release.yml"
CHECK_STEP = "Check the tag and that npm does not have this version"


def job(text, name):
    """The text of one job, from its key to the next top-level job key."""
    match = re.search(rf"(?ms)^  {name}:\n(.*?)(?=^  \S|\Z)", text.split("\njobs:\n", 1)[1])
    assert match, name
    return match.group(1)


def step_script(text, name):
    """The `run: |` block of the named step, dedented."""
    match = re.search(rf"(?ms)- name: {re.escape(name)}\n\s+run: \|\n(.*?)(?=^\s+- (?:name|uses):|\Z)", text)
    assert match, name
    return textwrap.dedent(match.group(1))


class ReleaseWorkflowTest(unittest.TestCase):
    def setUp(self):
        self.assertTrue(WORKFLOW.is_file(), "missing .github/workflows/release.yml")
        self.text = WORKFLOW.read_text()

    def test_releases_from_version_tags_only(self):
        self.assertRegex(self.text, r'(?m)^  push:\n    tags: \["\[0-9\]\+\.\[0-9\]\+\.\[0-9\]\+\*"\]$')
        self.assertNotIn("workflow_dispatch", self.text)
        self.assertNotIn("pull_request", self.text)

    def test_only_the_publish_job_can_publish_and_it_runs_no_repository_code(self):
        self.assertRegex(self.text, r"(?m)^permissions:\n  contents: read\n\n")
        self.assertEqual(self.text.count("id-token: write"), 1)
        publish = job(self.text, "publish")
        self.assertIn("id-token: write", publish)
        self.assertNotIn("id-token", job(self.text, "check"))
        self.assertNotIn("actions/checkout", publish)
        self.assertIn("needs: check", publish)
        for forbidden in ("secrets.", "NODE_AUTH_TOKEN", "NPM_TOKEN", "_authToken", "npm install"):
            self.assertNotIn(forbidden, self.text)

    def test_the_github_release_comes_after_npm_accepts_the_version(self):
        release = job(self.text, "github-release")
        self.assertIn("needs: publish", release)
        self.assertIn("contents: write", release)
        self.assertIn("--verify-tag", release)

    def test_every_action_is_pinned_to_a_commit(self):
        uses = re.findall(r"uses: (\S+)", self.text)
        self.assertTrue(uses)
        for ref in uses:
            self.assertRegex(ref, r"^[\w.-]+/[\w.-]+@[0-9a-f]{40}$", ref)
        self.assertIn("persist-credentials: false", self.text)

    def test_publishes_only_the_checked_archive(self):
        check, publish = job(self.text, "check"), job(self.text, "publish")
        self.assertLess(check.index("scripts/validate.py --root"), check.index("upload-artifact"))
        self.assertIn("tests.tooling.test_package", check)
        self.assertLess(publish.index("package.sha256"), publish.index("npm publish \"$dir"))


class TagCheckTest(unittest.TestCase):
    """Runs the workflow's own tag check against a stand-in npm."""

    def setUp(self):
        if not shutil.which("bash") or not shutil.which("node"):
            self.skipTest("needs bash and node")
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "bin").mkdir()
        (self.root / "package.json").write_text(json.dumps({"name": "@fcoouto/vibe-workflow", "version": "1.2.3"}))
        self.script = step_script(WORKFLOW.read_text(), CHECK_STEP)

    def run_check(self, tag, npm_output, npm_status):
        npm = self.root / "bin/npm"
        npm.write_text(f"#!/bin/sh\necho '{npm_output}'\nexit {npm_status}\n")
        npm.chmod(0o755)
        env = dict(os.environ, GITHUB_REF_NAME=tag, PATH=f"{self.root / 'bin'}:{os.environ['PATH']}")
        return subprocess.run(["bash", "-e", "-c", self.script], cwd=self.root, env=env,
                              capture_output=True, text=True, timeout=30)

    def test_a_new_version_passes(self):
        run = self.run_check("1.2.3", "npm error code E404", 1)
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)

    def test_a_tag_that_differs_from_the_version_fails(self):
        run = self.run_check("1.2.4", "npm error code E404", 1)
        self.assertEqual(run.returncode, 1)
        self.assertIn("does not match package.json version 1.2.3", run.stdout)

    def test_a_version_already_on_npm_fails(self):
        run = self.run_check("1.2.3", "1.2.3", 0)
        self.assertEqual(run.returncode, 1)
        self.assertIn("already on npm", run.stdout)

    def test_a_registry_error_fails_instead_of_counting_as_new(self):
        run = self.run_check("1.2.3", "npm error code E503", 1)
        self.assertEqual(run.returncode, 1)
        self.assertIn("Could not check npm", run.stdout)


if __name__ == "__main__":
    unittest.main()
