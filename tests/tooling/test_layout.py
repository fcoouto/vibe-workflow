import os
import pwd
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
COMMAND = "python3 -B -m unittest discover -s tests -t ."


class DiscoveryTest(unittest.TestCase):
    def test_runtime_modules_that_locate_the_repo_count_their_folder_depth(self):
        # A helper process or rules file found through Path(__file__).parents[n] breaks silently when a module moves.
        import ast
        import importlib
        for name in ("runtime.accounts.opencode_account", "runtime.plans.go.usage", "runtime.selection.routing_paths"):
            with self.subTest(module=name):
                source = Path(importlib.import_module(name).__file__)
                depths = {node.slice.value for node in ast.walk(ast.parse(source.read_text()))
                          if isinstance(node, ast.Subscript) and isinstance(node.value, ast.Attribute)
                          and node.value.attr == "parents" and isinstance(node.slice, ast.Constant)}
                self.assertEqual(len(depths), 1)
                self.assertEqual(source.resolve().parents[depths.pop()], ROOT)
        from runtime.selection import routing_paths
        self.assertTrue(routing_paths.RULES.is_file())

    def test_filtered_discovery_without_a_top_level_dir_is_refused(self):
        # test_routing.py is pure logic, so the unrefused run is harmless; it still passes or fails on its own merits.
        done = subprocess.run([sys.executable, "-B", "-m", "unittest", "discover", "-s", "tests", "-p", "test_routing.py"],
                              cwd=ROOT, capture_output=True, text=True, timeout=120)
        self.assertNotEqual(done.returncode, 0, done.stderr)
        self.assertIn("-t .", done.stderr)

    def test_home_is_not_the_real_home(self):
        real = os.path.realpath(pwd.getpwuid(os.getuid()).pw_dir)
        self.assertNotEqual(os.path.realpath(os.environ["HOME"]), real, f"tests ran against the real home; run: {COMMAND}")

    def test_runner_home_drops_an_xdg_config_home_outside_it(self):
        # A runner-made home is deferred to; an XDG_CONFIG_HOME outside that home must not survive the import.
        with tempfile.TemporaryDirectory() as tmp:
            tmp = os.path.realpath(tmp)
            home, outside = os.path.join(tmp, "home"), os.path.join(tmp, "outside-config")
            os.makedirs(home)
            env = dict(os.environ, HOME=home, VCW_TEST_HOME=home, XDG_CONFIG_HOME=outside)
            env.pop("OPENCODE_CONFIG_DIR", None)
            done = subprocess.run([sys.executable, "-B", "-c", "import os, tests; print(repr(os.environ.get('XDG_CONFIG_HOME')))"],
                                  cwd=ROOT, env=env, capture_output=True, text=True, timeout=120)
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertEqual(done.stdout.strip(), "None")


if __name__ == "__main__":
    unittest.main()
