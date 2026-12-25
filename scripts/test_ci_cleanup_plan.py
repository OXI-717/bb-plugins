"""The cleanup plan names only rebuildable caches, worktrees with a merged pull request and idle dependencies."""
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

    def restorable(self):
        return [item["relpath"] for item in self.plan()["restorable"]]

    def install(self, tree, *folders):
        for folder in folders:
            (tree / folder / "node_modules/pkg").mkdir(parents=True)

    def test_dependencies_of_idle_copies_whatever_the_pull_request(self):
        plugin = "plugins/one"
        self.install(self.tree("merged", days=5), plugin)
        self.install(self.tree("open", days=9, merged=False), "plugins/two", plugin, "scripts/ui-smoke")
        self.install(self.tree("fresh", days=2, merged=False), plugin)
        locked = self.tree("locked", merged=False)
        self.install(locked, plugin)
        self.git(self.root, "worktree", "lock", str(locked))
        detached = self.tree("detached", days=7, merged=False)
        self.install(detached, plugin)
        self.git(detached, "switch", "-q", "--detach", days=7)
        self.install(self.root, plugin)
        expected = [".worktrees/open/plugins/one/node_modules", ".worktrees/open/plugins/two/node_modules",
                    ".worktrees/open/scripts/ui-smoke/node_modules", ".worktrees/detached/plugins/one/node_modules",
                    ".worktrees/merged/plugins/one/node_modules"]
        self.assertEqual(self.restorable(), expected)
        self.assertEqual([item["relpath"] for item in self.plan()["worktrees"]], [".worktrees/merged"])
        self.git(self.root, "reflog", "expire", "--all")  # what `git gc` does: every log file is new now
        self.assertEqual(self.restorable(), expected)

    def test_only_installed_directories_are_restorable(self):
        tree = self.tree("open", merged=False)
        self.install(tree, ".", "plugins/one/lib", ".qa/visual")
        for name in ("plugins/one/dist", "plugins/one/coverage", ".cache", ".secrets"):
            (tree / name).mkdir(parents=True)
        (tree / "plugins/file").mkdir()
        (tree / "plugins/file/node_modules").write_text("")
        (tree / "plugins/link").mkdir()
        (tree / "plugins/link/node_modules").symlink_to(tree / "node_modules")
        self.assertEqual(self.restorable(), [])

    def test_the_list_never_gets_too_long(self):
        for name, days in (("newer", 5), ("older", 9)):
            self.install(self.tree(name, days=days, merged=False), *(f"plugins/p{number}" for number in range(300)))
        found = self.restorable()
        self.assertEqual(len(found), 500)
        self.assertEqual(sum(path.startswith(".worktrees/older/") for path in found), 300)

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
