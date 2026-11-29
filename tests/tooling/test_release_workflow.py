"""The release workflow keeps npm and GitHub releases in step, without stored npm credentials."""
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile
import textwrap
import unittest

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = ROOT / ".github/workflows/release.yml"
NAME = "@fcoouto/vibe-workflow"


def job(text, name):
    """The text of one job, from its key to the next top-level job key."""
    match = re.search(rf"(?ms)^  {name}:\n(.*?)(?=^  \S|\Z)", text.split("\njobs:\n", 1)[1])
    assert match, name
    return match.group(1)


def step_script(text, name):
    """The `run: |` block of the named step, dedented."""
    match = re.search(rf"(?ms)- name: {re.escape(name)}\n(?:\s+env:\n(?:\s+\w+: .*\n)+)?\s+run: \|\n(.*?)(?=^\s+- (?:name|uses):|^  \S|\Z)",
                      text)
    assert match, name
    return textwrap.dedent(match.group(1))


class ReleaseWorkflowTest(unittest.TestCase):
    def setUp(self):
        self.assertTrue(WORKFLOW.is_file(), "missing .github/workflows/release.yml")
        self.text = WORKFLOW.read_text()

    def test_releases_from_version_tags_only(self):
        self.assertIn('  push:\n    tags: ["[0-9]+.[0-9]+.[0-9]+", "[0-9]+.[0-9]+.[0-9]+-*"]\n', self.text)
        self.assertNotIn("workflow_dispatch", self.text)
        self.assertNotIn("pull_request", self.text)

    def test_only_the_publish_job_can_publish_and_it_runs_no_repository_code(self):
        self.assertRegex(self.text, r"(?m)^permissions:\n  contents: read\n\n")
        self.assertEqual(self.text.count("id-token: write"), 1)
        publish = job(self.text, "publish")
        self.assertIn("id-token: write", publish)
        self.assertIn("environment: npm", publish)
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

    def test_the_check_job_validates_the_archive_before_handing_it_on(self):
        check = job(self.text, "check")
        self.assertLess(check.index("scripts/validate.py --root"), check.index("upload-artifact"))
        self.assertIn("tests.tooling.test_package", check)


class StepTest(unittest.TestCase):
    """Runs one of the workflow's shell steps with stand-in npm and gh programs."""

    def setUp(self):
        if not shutil.which("bash") or not shutil.which("node"):
            self.skipTest("needs bash and node")
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "bin").mkdir()
        self.log = self.root / "calls.log"
        self.text = WORKFLOW.read_text()

    def tool(self, name, body):
        path = self.root / "bin" / name
        path.write_text(f'#!/bin/sh\necho "{name} $*" >> "{self.log}"\n{body}\n')
        path.chmod(0o755)

    def run_step(self, step, tag, **env):
        env = dict(os.environ, GITHUB_REF_NAME=tag, RUNNER_TEMP=str(self.root), GITHUB_SHA="a" * 40,
                   GH_REPO="fcoouto/vibe-workflow", PATH=f"{self.root / 'bin'}:{os.environ['PATH']}", **env)
        return subprocess.run(["bash", "-e", "-c", step_script(self.text, step)], cwd=self.root, env=env,
                              capture_output=True, text=True, timeout=30)

    def calls(self):
        return self.log.read_text() if self.log.exists() else ""


class TagCheckTest(StepTest):
    STEP = "Check the tag and that npm does not have this version"

    def check(self, tag, npm_body, version="1.2.3"):
        (self.root / "package.json").write_text(json.dumps({"name": NAME, "version": version}))
        self.tool("npm", npm_body)
        return self.run_step(self.STEP, tag)

    not_found = "echo '{\"error\":{\"code\":\"E404\",\"summary\":\"Not found\"}}'; exit 1"

    def test_a_new_version_passes(self):
        run = self.check("1.2.3", self.not_found)
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)

    def test_a_tag_that_differs_from_the_version_fails(self):
        run = self.check("1.2.4", self.not_found)
        self.assertEqual(run.returncode, 1)
        self.assertIn("does not match package.json version 1.2.3", run.stdout)

    def test_a_version_with_build_metadata_fails(self):
        run = self.check("1.2.3+build-7", self.not_found, version="1.2.3+build-7")
        self.assertEqual(run.returncode, 1)
        self.assertIn("build metadata", run.stdout)

    def test_a_version_already_on_npm_fails(self):
        run = self.check("1.2.3", "echo '\"1.2.3\"'; exit 0")
        self.assertEqual(run.returncode, 1)
        self.assertIn("already on npm", run.stdout)

    def test_a_registry_error_mentioning_e404_still_fails(self):
        run = self.check("1.2.3", "echo '{\"error\":{\"code\":\"E503\",\"summary\":\"after E404 retry\"}}'; exit 1")
        self.assertEqual(run.returncode, 1)
        self.assertIn("error code: E503", run.stdout)


class PublishStepTest(StepTest):
    STEP = "Publish the checked archive"

    def archive(self, name=NAME, version="1.2.3", sha=None):
        folder = self.root / "release"
        folder.mkdir(exist_ok=True)
        data = json.dumps({"name": name, "version": version}).encode()
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode="w:gz") as tar:
            info = tarfile.TarInfo("package/package.json")
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
        (folder / "package.tgz").write_bytes(buffer.getvalue())
        (folder / "package.sha256").write_text((sha or hashlib.sha256(buffer.getvalue()).hexdigest()) + "\n")

    def publish(self, tag="1.2.3", npm_version="11.19.1"):
        self.tool("npm", f'[ "$1" = --version ] && echo {npm_version}; exit 0')
        return self.run_step(self.STEP, tag)

    def published(self):
        return [line for line in self.calls().splitlines() if line.startswith("npm publish")]

    def test_a_checked_archive_is_published_without_lifecycle_scripts(self):
        self.archive()
        run = self.publish()
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        self.assertEqual(len(self.published()), 1)
        self.assertIn("--ignore-scripts", self.published()[0])
        self.assertIn("--tag latest", self.published()[0])

    def test_a_prerelease_goes_to_next(self):
        self.archive(version="1.2.3-rc.1")
        run = self.publish(tag="1.2.3-rc.1")
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        self.assertIn("--tag next", self.published()[0])

    def test_nothing_is_published_for_a_changed_archive_a_wrong_identity_or_an_old_npm(self):
        cases = {"checksum": dict(sha="0" * 64), "name": dict(name="vibe-workflow"), "version": dict(version="1.2.4")}
        for label, archive in cases.items():
            with self.subTest(label):
                self.log.unlink(missing_ok=True)
                self.archive(**archive)
                self.assertNotEqual(self.publish().returncode, 0)
                self.assertEqual(self.published(), [])
        self.log.unlink(missing_ok=True)
        self.archive()
        self.assertNotEqual(self.publish(npm_version="11.5.0").returncode, 0)
        self.assertEqual(self.published(), [])


class GithubReleaseStepTest(StepTest):
    STEP = "Create the GitHub release for the tag"

    def release(self, tagged, view, tag="1.2.3"):
        folder = self.root / "release"
        folder.mkdir(exist_ok=True)
        (folder / f"vibe-workflow-{tag}.zip").write_bytes(b"zip")
        self.tool("gh", f'case "$1 $2" in "api "*) echo {tagged} ;; "release view") {view} ;; esac; exit 0')
        return self.run_step(self.STEP, tag)

    def view(self, draft=False, prerelease=False, digest=None, name="vibe-workflow-1.2.3.zip"):
        digest = digest or "sha256:" + hashlib.sha256(b"zip").hexdigest()
        info = {"isDraft": draft, "isPrerelease": prerelease, "assets": [{"name": name, "digest": digest}]}
        return f"echo '{json.dumps(info)}'"

    def created(self):
        return "gh release create" in self.calls()

    def test_creates_the_release_for_the_built_commit_resolved_as_a_tag(self):
        run = self.release("a" * 40, "exit 1")
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        self.assertIn("commits/refs/tags/1.2.3", self.calls())
        self.assertTrue(self.created())

    def test_a_prerelease_tag_creates_a_prerelease(self):
        run = self.release("a" * 40, "exit 1", tag="1.2.3-rc.1")
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        self.assertIn("--prerelease", self.calls())

    def test_a_moved_tag_fails(self):
        run = self.release("b" * 40, "exit 1")
        self.assertEqual(run.returncode, 1)
        self.assertIn("now points at", run.stdout)
        self.assertFalse(self.created())

    def test_a_published_release_with_this_zip_is_left_alone(self):
        run = self.release("a" * 40, self.view())
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        self.assertFalse(self.created())

    def test_an_incomplete_or_different_release_fails_instead_of_passing(self):
        cases = {"draft": self.view(draft=True), "prerelease flag": self.view(prerelease=True),
                 "other zip": self.view(digest="sha256:" + "0" * 64), "no zip": self.view(name="other.zip")}
        for label, view in cases.items():
            with self.subTest(label):
                self.log.unlink(missing_ok=True)
                run = self.release("a" * 40, view)
                self.assertEqual(run.returncode, 1)
                self.assertIn("Fix or delete it", run.stdout)
                self.assertFalse(self.created())


if __name__ == "__main__":
    unittest.main()
