"""Exercise the public CLI and clean export, never personal native accounts."""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[2]


class PackageTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.env = dict(os.environ, HOME=str(self.root), VCW_TEST_HOME=str(self.root),
                        XDG_STATE_HOME=str(self.root / "fresh-state"))

    def cli(self, data, state=None, cwd=None, extra=()):
        self.assertTrue((ROOT / "scripts/select.py").is_file(), "standalone JSON CLI is missing")
        return subprocess.run([sys.executable, "-I", "-B", str(ROOT / "scripts/select.py"),
                               "--state-dir", str(state or self.root / "state"), *extra],
                              input=data, cwd=cwd or self.root, env=self.env, capture_output=True, timeout=5)

    def request(self, **extra):
        models = [dict(provider="openai", id="gpt-6-2-sol", model=None, family=None, variants=["high"],
                       context=None, released=5)]
        return json.dumps(dict(dict(v=2, work_kind="review", task=dict(files="1-2", spec="exact", risk="reversible"),
                                    models=models), **extra)).encode()

    def test_cli_empty_model_list_has_no_effects(self):
        run = self.cli(self.request(models=[]))
        self.assertEqual(run.returncode, 0, run.stderr)
        answer = json.loads(run.stdout)
        self.assertEqual((answer["state"], answer["reason"]), ("no_selection", "no_models"))
        self.assertFalse((self.root / "state").exists())
        self.assertFalse((self.root / "fresh-state").exists())
        for key in ("admission", "reservation", "spend_permit"):
            self.assertIs(answer[key], False)

    def test_cli_without_account_evidence_has_no_eligible_route(self):
        answer = json.loads(self.cli(self.request()).stdout)
        self.assertEqual((answer["state"], answer["reason"], answer["route"]), ("no_selection", "no_eligible_route", None))
        self.assertFalse(answer["admission"])

    def test_cli_council_roster_without_account_evidence(self):
        models = [dict(provider="openai", id="gpt-6-2-sol", model=None, family=None, variants=["high"],
                       context=None, released=5)]
        run = self.cli(json.dumps(dict(v=1, models=models)).encode(), extra=["--council-roster"])
        self.assertEqual(run.returncode, 0, run.stderr)
        answer = json.loads(run.stdout)
        self.assertEqual(answer["state"], "checked")
        self.assertEqual([seat["status"] for seat in answer["seats"]], ["billing_unverified"])

    def test_cli_council_roster_refuses_invalid_input(self):
        run = self.cli(b"PRIVATE-SENTINEL", extra=["--council-roster"])
        self.assertEqual(run.stdout.strip(), b'{"state":"failed"}')
        self.assertNotIn(b"PRIVATE-SENTINEL", run.stdout + run.stderr)

    def test_cli_chatgpt_limit(self):
        run = self.cli(b"", extra=["--chatgpt-limit"])
        self.assertEqual(run.returncode, 0, run.stderr)
        answer = json.loads(run.stdout)
        self.assertEqual((answer["state"], answer["source"]), ("marked", "fallback"))
        self.assertGreater(answer["until"], int(time.time()))
        self.assertEqual((self.root / "state/chatgpt-limit.json").stat().st_mode & 0o777, 0o600)

    def test_cli_chatgpt_limit_rejects_a_malformed_explicit_watermark(self):
        for raw in (b'{"observed_at_ms":true,"event_id":"private"}', b'{"observed_at_ms":'):
            run = self.cli(raw, extra=["--chatgpt-limit"])
            self.assertEqual(json.loads(run.stdout), {"state": "failed"})
            self.assertFalse((self.root / "state/chatgpt-limit.json").exists())

    def test_cli_chatgpt_limit_does_not_echo_a_corrupt_stored_source(self):
        marked = self.cli(b"null", extra=["--chatgpt-limit"])
        self.assertEqual(json.loads(marked.stdout)["state"], "marked")
        path = self.root / "state/chatgpt-limit.json"
        mark = json.loads(path.read_text())
        mark["source"] = {"private": "PRIVATE-SENTINEL"}
        path.write_text(json.dumps(mark))
        raw = b'{"observed_at_ms":1,"event_id":"11111111111111111111111111111111"}'
        run = self.cli(raw, extra=["--chatgpt-limit"])
        self.assertEqual(json.loads(run.stdout), {"state": "failed"})

    def test_cli_refresh_skips_a_fresh_cache_without_echo(self):
        state = self.root / "state"
        state.mkdir(mode=0o700)
        now = int(time.time())
        (state / "openrouter-models.json").write_text(json.dumps(dict(
            version=1, fetched_at=now, attempt_at=now, failures=0, models={}, unscored={})))
        (state / "openrouter-models.json").chmod(0o600)
        run = self.cli(b'{"wanted":["PRIVATE-SENTINEL"]}', extra=["--refresh"])
        self.assertEqual(run.stdout.strip(), b'{"state":"skipped"}')
        self.assertNotIn(b"PRIVATE-SENTINEL", run.stdout + run.stderr)

    def test_cli_refuses_invalid_oversized_non_json_and_relative_paths_without_echo(self):
        for raw, state in [(b"PRIVATE-SENTINEL", None), (b"x" * 65537, None),
                           (self.request(command="PRIVATE-SENTINEL"), None),
                           (self.request(), Path("relative"))]:
            with self.subTest(state=state, size=len(raw)):
                run = self.cli(raw, state)
                self.assertEqual(json.loads(run.stdout)["state"], "blocked")
                self.assertNotIn(b"PRIVATE-SENTINEL", run.stdout + run.stderr)
                self.assertLess(len(run.stdout), 65536)

    def build(self, output):
        return subprocess.run([sys.executable, "-B", str(ROOT / "scripts/package.py"),
                               "--output", str(output)], env=self.env, capture_output=True, timeout=15)

    def test_export_runs_without_repo_and_excludes_all_unapproved_files(self):
        output = self.root / "export"
        run = self.build(output)
        self.assertEqual(run.returncode, 0, run.stderr.decode())
        files = {path.relative_to(output).as_posix() for path in output.rglob("*") if path.is_file()}
        expected = {"index.js", "src/project.js", "src/onboarding.js", "src/pr-advice.js", "src/advice.js", "src/primary-checkout-note.js", "src/skill-advice.js", "src/merged-worktrees.js", "src/session-facts.js", "src/session-evidence.js", "src/session-titles.js", "src/council.js",
                     "src/chatgpt-limit-events.js", "src/claude-limit-events.js", "src/google-limit-events.js", "src/security-partners.js", "src/rating-reminder.js", "src/routes.js", "src/dispatch-note.js", "src/agy-client.js", "src/layout-watcher.js", "src/cli-providers.js", "src/agy-limit-events.js", "src/agy-notes.js", "src/agy-session-move.js", "src/request-check.js", "src/orchestrator-endpoint.js", "src/launcher.js", "src/headless-gate.js", "src/headless-picks.js", "src/headless-rpc.js", "package.json", "README.md", "LICENSE", "assets/logo.png",
                    "skills/vibe-onboard-project/SKILL.md", "skills/vibe-onboard-project/references/procedure.md",
                    "skills/vibe-prepare-my-workspace/SKILL.md", "skills/vibe-prepare-my-workspace/references/procedure.md",
                    "skills/vibe-prepare-my-workspace/scripts/check.py", "skills/vibe-prepare-my-workspace/partners.json",
                    "skills/vibe-council/SKILL.md", "skills/vibe-council/references/procedure.md",
                    "skills/vibe-council/references/brief-template.md",
                    "skills/vibe-council/references/record-template.md",
                    "skills/vibe-project-layout/SKILL.md", "skills/vibe-project-layout/references/procedure.md",
                    "skills/vibe-project-layout/references/layouts.md",
                    "skills/vibe-pull-requests/SKILL.md", "skills/vibe-pull-requests/references/procedure.md",
                    "skills/vibe-pull-requests/references/pull-request-template.md",
                    "skills/vibe-pull-requests/references/worktree-cleanup.md",
                    "skills/vibe-pull-requests/scripts/archive.py",
                    "skills/vibe-pull-requests/scripts/leftovers.py",
                    "skills/vibe-security-review/SKILL.md", "skills/vibe-security-review/references/ship-check.md",
                    "skills/vibe-security-review/references/full-review.md", "skills/vibe-security-review/references/reviewer-brief.md",
                    "skills/vibe-security-review/references/report-storage.md",
                    "skills/vibe-security-review/scripts/store_report.py",
                    "skills/smart-router/SKILL.md",
                    "scripts/select.py", "scripts/run_queued.py", "scripts/vibe-select.py", "config/routes.json",
                    "config/metered-routes.json"}
        expected |= {"runtime/" + name + ".py" for name in [
            "__init__", "storage", "processes", "https_reader", "private_folder", "selection/__init__", "selection/selector",
            "selection/routing", "selection/routing_paths", "selection/usage_balance", "selection/council",
            "selection/review", "selection/scores", "selection/feedback", "selection/headless", "accounts/__init__",
            "accounts/opencode_account", "accounts/opencode_cli", "accounts/opencode_credentials", "accounts/subscription_billing", "accounts/continuity",
            "accounts/routing_observations", "accounts/metered_source", "plans/__init__", "plans/claude/__init__", "plans/claude/usage",
            "plans/claude/quota", "plans/claude/probe", "plans/claude/catalog", "plans/chatgpt/__init__",
            "plans/chatgpt/codex", "plans/chatgpt/limit", "plans/chatgpt/reading_pause", "plans/go/__init__",
            "plans/go/usage", "plans/google/__init__", "plans/google/limit", "plans/google/usage", "plans/antigravity/__init__", "plans/antigravity/route", "plans/antigravity/agy"]}
        self.assertEqual(files, expected)
        self.assertEqual(json.loads((output / "package.json").read_text())["name"], "@fcoouto/vibe-workflow")
        self.assertEqual((output / "assets/logo.png").read_bytes(), (ROOT / "assets/logo.png").read_bytes())
        for path in output.rglob("*"):
            if path.suffix in (".py", ".js", ".cjs", ".json", ".md"):
                self.assertNotIn(os.fsencode(self.root), path.read_bytes())
        check = subprocess.run([sys.executable, "-I", "-B", str(output / "scripts/select.py"),
                                "--state-dir", str(self.root / "absent")], input=self.request(models=[]),
                               env=self.env, cwd=self.root, capture_output=True, timeout=5)
        self.assertEqual(json.loads(check.stdout)["reason"], "no_models")
        node = subprocess.run(["node", "--input-type=module", "-e", """
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
const plugin = (await import(pathToFileURL(process.argv[1]))).default
assert.equal(plugin.id, 'vibe-workflow')
const tools = [], skills = []
await plugin.setup({
  location: { directory: process.cwd() }, options: {},
  tool: { transform: async f => f({ add: t => tools.push(t.name) }) },
  skill: { transform: async f => f({ add: s => skills.push(s) }) },
  session: { hook: async () => {} },
})
assert.deepEqual(tools.sort(), ['smart_router_feedback', 'smart_router_select', 'vibe_council_roster', 'vibe_workflow_onboard'])
assert.deepEqual(skills.map(({id, name}) => [id, name]), [['vibe-onboard-project', 'vibe-onboard-project'],
  ['vibe-prepare-my-workspace', 'vibe-prepare-my-workspace'], ['vibe-pull-requests', 'vibe-pull-requests'], ['vibe-council', 'vibe-council'],
  ['vibe-project-layout', 'vibe-project-layout'], ['vibe-security-review', 'vibe-security-review'],
  ['smart-router', 'smart-router']])
assert.match(await readFile(new URL('./references/procedure.md', pathToFileURL(skills[0].path)), 'utf8'),
  /Use Smart Router for this project\\?/)
""", str(output / "index.js")], env=self.env, cwd=self.root, capture_output=True, text=True, timeout=10)
        self.assertEqual(node.returncode, 0, node.stderr)

    def test_export_never_replaces_an_existing_directory(self):
        output = self.root / "owned"
        output.mkdir()
        (output / "keep").write_text("user data")
        run = self.build(output)
        self.assertNotEqual(run.returncode, 0)
        self.assertEqual((output / "keep").read_text(), "user data")

    def test_npm_pack_matches_the_export_even_with_local_files(self):
        # npm ships only package.json "files"; stray local files beside shipped ones must stay out.
        sys.path.insert(0, str(ROOT / "scripts"))
        from manifest import FILES
        output = self.root / "checkout"
        self.assertEqual(self.build(output).returncode, 0)
        for name in ("runtime/local-notes.txt", "config/local.json", "skills/vibe-council/scratch.md"):
            (output / name).write_text("local only")
        run = subprocess.run(["npm", "pack", "--dry-run", "--json", "--ignore-scripts", "--offline"],
                             cwd=output, env=self.env, capture_output=True, text=True, timeout=30)
        self.assertEqual(run.returncode, 0, run.stderr)
        packed, = json.loads(run.stdout)
        self.assertEqual({entry["path"] for entry in packed["files"]}, set(FILES))

    def test_package_metadata_is_ready_for_the_public_registry(self):
        package = json.loads((ROOT / "package.json").read_text())
        self.assertNotIn("private", package)
        # npm refused the bare name as too close to an existing package; the scope cannot collide.
        self.assertEqual(package["name"], "@fcoouto/vibe-workflow")
        self.assertEqual(package["exports"], {".": "./index.js"})
        # Shown on the npm page and by `npm fund`.
        self.assertEqual(package["author"], "fcoouto (https://github.com/fcoouto)")
        self.assertEqual(package["funding"], {"type": "individual", "url": "https://buy.stripe.com/aFa6oJ4KwdFX6D0892fYY01"})
        for word in ("opencode", "opencode-plugin", "coding-agent", "agent-skills"):
            self.assertIn(word, package["keywords"])
        self.assertEqual(package["publishConfig"], {"access": "public", "registry": "https://registry.npmjs.org/"})
        self.assertEqual(package["repository"]["url"], "git+https://github.com/fcoouto/vibe-workflow.git")
        # The pack test runs on a clean export; this keeps the checkout's own list from naming anything more.
        sys.path.insert(0, str(ROOT / "scripts"))
        from manifest import FILES
        self.assertEqual(package["files"], [name for name in FILES if name != "package.json"])

    def test_validator_rejects_legacy_files_and_imports_in_export(self):
        output = self.root / "export"
        self.assertEqual(self.build(output).returncode, 0)
        def check():
            return subprocess.run([sys.executable, "-B", str(ROOT / "scripts/validate.py"),
                                   "--root", str(output)], env=self.env, capture_output=True, timeout=10)
        self.assertEqual(check().returncode, 0)
        upgrade = output / "src/agy-client.js"
        original = upgrade.read_text()
        upgrade.write_text(original + "\n// /home/test/local\n")
        self.assertNotEqual(check().returncode, 0)
        upgrade.write_text(original)
        (output / "runtime/ledger.py").write_text("SECRET = 1\n")
        self.assertNotEqual(check().returncode, 0)
        (output / "runtime/ledger.py").unlink()
        with (output / "runtime/selection/selector.py").open("a") as out:
            out.write("\nimport requests\n")
        self.assertNotEqual(check().returncode, 0)


if __name__ == "__main__":
    unittest.main()
