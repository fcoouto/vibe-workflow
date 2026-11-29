"""The npm release workflow keeps npm in step with GitHub releases, without stored credentials."""
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = ROOT / ".github/workflows/release.yml"


class ReleaseWorkflowTest(unittest.TestCase):
    def setUp(self):
        self.assertTrue(WORKFLOW.is_file(), "missing .github/workflows/release.yml")
        self.text = WORKFLOW.read_text()

    def test_publishes_when_a_github_release_is_published_or_on_request(self):
        self.assertRegex(self.text, r"(?m)^  release:\n    types: \[published\]$")
        self.assertRegex(self.text, r"(?m)^  workflow_dispatch:$")

    def test_authenticates_only_through_trusted_publishing(self):
        self.assertRegex(self.text, r"(?m)^  id-token: write$")
        self.assertRegex(self.text, r"(?m)^  contents: read$")
        for forbidden in ("secrets.", "NODE_AUTH_TOKEN", "NPM_TOKEN", "_authToken"):
            self.assertNotIn(forbidden, self.text)

    def test_every_action_is_pinned_to_a_commit(self):
        uses = re.findall(r"uses: (\S+)", self.text)
        self.assertTrue(uses)
        for ref in uses:
            self.assertRegex(ref, r"^[\w.-]+/[\w.-]+@[0-9a-f]{40}$", ref)
        self.assertIn("persist-credentials: false", self.text)

    def test_refuses_a_tag_that_differs_from_the_package_version(self):
        self.assertIn("does not match package.json version", self.text)

    def test_checks_the_exact_archive_it_publishes(self):
        steps = self.text.index("scripts/validate.py --root"), self.text.index('npm publish "$archive"')
        self.assertLess(*steps)
        self.assertIn("tests.tooling.test_package", self.text)


if __name__ == "__main__":
    unittest.main()
