"""The cleanup plan names only rebuildable caches and worktrees with a merged pull request."""
import json
import os
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

HOOK = Path(__file__).resolve().parent.parent / ".oxi/disk-cleanup"
DAY = 86400
# Answers like gh: a token, or for each asked branch the head recorded as merged.
GH = """#!/usr/bin/env python3
import json, pathlib, re, sys
if sys.argv[1:3] == ["auth", "token"]:
    print("stand"); sys.exit()
merged = json.loads(pathlib.Path(__file__).with_name("merged.json").read_text())
asked = re.findall(r'(b\\d+): pullRequests\\(headRefName: "([^"]+)", baseRefName: "main", states: MERGED', sys.argv[-1])
print(json.dumps({"data": {"repository": {
    key: {"nodes": [{"headRefOid": merged[branch]}] if branch in merged else []} for key, branch in asked}}}))
"""


class CleanupPlan(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        base = Path(directory.name).resolve()
        self.root, self.bin = base / "project", base / "bin"
        self.bin.mkdir()
        (self.bin / "gh").write_text(GH)
        (self.bin / "gh").chmod(0o755)
        self.env = {**{k: v for k, v in os.environ.items() if not k.startswith("GIT_")},
                    "PATH": f"{self.bin}:{os.environ['PATH']}", "GIT_CONFIG_GLOBAL": os.devnull,
                    "OXI_PROJECT_ROOT": str(self.root)}
        self.git(base, "init", "-q", "-b", "main", str(self.root))
        (self.root / ".gh-account").write_text("stand\n")
        self.commit(self.root)
        self.merged = {}

    def git(self, cwd, *args, days=0):
        date = f"{int(time.time() - days * DAY)} +0000"
        identity = {f"GIT_{who}_{what}": value for who in ("AUTHOR", "COMMITTER")
                    for what, value in (("NAME", "t"), ("EMAIL", "t@example.invalid"), ("DATE", date))}
        return subprocess.run(["git", *args], cwd=cwd, env={**self.env, **identity}, check=True, text=True,
                              capture_output=True).stdout.strip()

    def commit(self, cwd, days=0):
        self.git(cwd, "commit", "-q", "--allow-empty", "-m", "work", days=days)

    def tree(self, name, days=9, merged=True):
        path = self.root / ".worktrees" / name
        self.git(self.root, "worktree", "add", "-q", "-b", name, str(path), days=days)
        self.commit(path, days)
        if merged:
            self.merged[name] = self.git(path, "rev-parse", "HEAD")
        return path

    def plan(self):
        (self.bin / "merged.json").write_text(json.dumps(self.merged))
        result = subprocess.run([str(HOOK), "--mode", "plan", "--json"], cwd=self.root, env=self.env, text=True,
                                capture_output=True)
        return json.loads(result.stdout) if result.returncode == 0 else None

    def test_only_idle_copies_with_exactly_the_merged_head(self):
        self.tree("done")
        self.tree("open", merged=False)
        self.tree("fresh", days=1)
        self.commit(self.tree("more-work"), days=8)
        self.git(self.root, "worktree", "lock", str(self.tree("locked")))
        self.assertEqual([item["relpath"] for item in self.plan()["worktrees"]], [".worktrees/done"])
        self.git(self.root, "reflog", "expire", "--all")  # what `git gc` does to every log
        self.assertEqual([item["relpath"] for item in self.plan()["worktrees"]], [".worktrees/done"])

    def test_no_answer_from_github_is_an_error(self):
        self.tree("done")
        (self.bin / "gh").write_text("#!/bin/sh\nexit 1\n")
        self.assertIsNone(self.plan())

    def test_only_idle_caches_and_never_evidence(self):
        old = time.time() - 9 * DAY
        for name in ("plugins/one/coverage", "plugins/two/coverage", ".cache", ".qa", ".task-runner", ".secrets"):
            (self.root / name).mkdir(parents=True)
            if name != "plugins/two/coverage":
                os.utime(self.root / name, (old, old))
        self.assertEqual([item["relpath"] for item in self.plan()["paths"]], ["plugins/one/coverage"])


if __name__ == "__main__":
    unittest.main()
