import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("check_hygiene.py")
SIBLING = "oXi-717/" + "synthetic-unlisted-repository"
PRIVATE_PATH = "/home/" + "synthetic-user/project"
SYNTHETIC_TOKEN = "ghp" + "_" + "0" * 36


class HygieneTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "scripts").mkdir()
        self.script = self.root / "scripts" / SCRIPT.name
        shutil.copyfile(SCRIPT, self.script)
        self.git("init", "-q")
        self.git("config", "user.name", "Synthetic Tester")
        self.git("config", "user.email", "tester@example.invalid")
        self.git("config", "commit.gpgsign", "false")
        self.commit("Base")

    def git(self, *args):
        return subprocess.run(
            ["git", *args], cwd=self.root, check=True, capture_output=True, text=True
        ).stdout.strip()

    def commit(self, subject, body=None):
        args = ["commit-tree", self.git("write-tree"), "-m", subject]
        if body is not None:
            args += ["-m", body]
        if subject != "Base":
            args += ["-p", self.git("rev-parse", "HEAD")]
        self.git("update-ref", "HEAD", self.git(*args))

    def scan(self, *args):
        result = subprocess.run(
            [sys.executable, self.script, *args], cwd=self.root, capture_output=True, text=True
        )
        output = result.stdout + result.stderr
        for sensitive in (SIBLING, PRIVATE_PATH, SYNTHETIC_TOKEN, "synthetic-unlisted-repository"):
            self.assertNotIn(sensitive, output)
        return result

    def test_tracked_content_and_filename(self):
        (self.root / "notes.md").write_text(f"({SIBLING}.git).\n{PRIVATE_PATH}")
        (self.root / "example.pem").write_bytes(b"\0")
        (self.root / ".env.synthetic").write_text("")
        (self.root / "scripts" / "copy.md").symlink_to(PRIVATE_PATH)
        self.git("add", "notes.md", "example.pem", ".env.synthetic", "scripts/copy.md")
        result = self.scan()
        self.assertEqual(result.returncode, 1)
        self.assertIn("[sibling-repo-ref]", result.stderr)
        self.assertEqual(result.stderr.count("[home-relative-path]"), 2)
        self.assertEqual(result.stderr.count("secret-like filename"), 2)
        self.assertNotIn("example.pem", result.stderr)

    def test_public_ref_accepts_case_and_punctuation(self):
        notes = self.root / "notes.md"
        notes.write_text(
            "(oxi-717/BB-Plugins.GIT). [OXI-717/bb-plugins#1] "
            "<https://github.com/OXI-717/bb>, OXI-717%2fMarketplace#1"
        )
        self.git("add", "notes.md")
        self.assertEqual(self.scan().returncode, 0)

    def test_text_file(self):
        p = self.root / "metadata.txt"
        p.write_text(f"{PRIVATE_PATH}\n{SYNTHETIC_TOKEN}")
        result = self.scan("--text-file", str(p))
        self.assertEqual(result.returncode, 1)
        self.assertIn("[home-relative-path]", result.stderr)
        self.assertIn("[github-token]", result.stderr)
        p.write_bytes(b"\x00\xff")
        self.assertNotEqual(self.scan("--text-file", str(p)).returncode, 0)

    def test_pr_fields(self):
        p = self.root / "event.json"
        for title, body, source in (
            (SIBLING, None, "PR title"),
            ("Public title", PRIVATE_PATH, "PR body"),
        ):
            p.write_text(json.dumps({"pull_request": {"title": title, "body": body}}))
            with self.subTest(source=source):
                result = self.scan("--pr-metadata", str(p))
                self.assertEqual(result.returncode, 1)
                self.assertIn(source, result.stderr)
        p.write_text(json.dumps({"pull_request": {"title": "Safe", "body": None}}))
        self.assertEqual(self.scan("--pr-metadata", str(p)).returncode, 0)

    def test_invalid_inputs_fail_closed(self):
        p = self.root / "event.json"
        for payload in ("{", "{}", '{"pull_request":{"title":"Safe"}}',
                        '{"pull_request":{"title":"Safe","body":[]}}',
                        '{"pull_request":{"title":"Safe","body":null,"body":42}}'):
            p.write_text(payload)
            with self.subTest(payload=payload):
                result = self.scan("--pr-metadata", str(p))
                self.assertNotEqual(result.returncode, 0)
        for span in ("missing..HEAD", "..HEAD", "HEAD...HEAD", "HEAD", "HEAD.."):
            with self.subTest(span=span):
                self.assertNotEqual(self.scan("--git-range", span).returncode, 0)
        self.assertNotEqual(self.scan("--text-file", "missing").returncode, 0)

    def test_range_scans_only_selected_commit_messages(self):
        base = self.git("rev-parse", "HEAD")
        self.commit("Public subject", SIBLING)
        middle = self.git("rev-parse", "HEAD")
        self.commit("Public follow-up")
        result = self.scan("--git-range", f"{base}..HEAD")
        self.assertEqual(result.returncode, 1)
        self.assertIn("commit message", result.stderr)
        self.assertIn("[sibling-repo-ref]", result.stderr)
        self.assertEqual(self.scan("--git-range", f"{middle}..HEAD").returncode, 0)
