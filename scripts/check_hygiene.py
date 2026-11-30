#!/usr/bin/env python3
"""Scan tracked files or publication metadata for generic leak classes.

With no options, scan tracked paths and their working-tree contents.
Explicit inputs can be combined. --git-range BASE..HEAD scans the full commit
messages reachable from HEAD but outside BASE, in a complete Git checkout.
--text-file PATH scans UTF-8 text. --pr-metadata PATH reads a UTF-8 GitHub
event JSON object with pull_request.title (string) and pull_request.body
(string or null), and scans those two fields.
Findings identify the rule and the input position without echoing input.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import stat
import subprocess
import sys
from collections.abc import Iterator
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("private-key-header", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY")),
    ("aws-access-key", re.compile(r"AKIA[0-9A-Z]{16}")),
    ("github-token", re.compile(r"(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}")),
    ("generic-api-key", re.compile(r"sk-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}")),
    ("home-relative-path", re.compile(r"[/\\](?:Users|home)[/\\][A-Za-z0-9_-]+", re.IGNORECASE)),
]

SIBLING_REPO_REF = re.compile(r"\bOXI-717(?:/|%2f)([A-Za-z0-9_.-]+)", re.IGNORECASE)
# GitHub API visibility must be public before adding a repository here.
PUBLIC_REPOS = {
    "ai-agents-relay-kit",
    "ai-native-toolkit",
    "aw-agent-time",
    "bb",
    "bb-plugin-handoff",
    "bb-plugin-workspaces",
    "bb-plugins",
    "marketplace",
    "olcrtc",
    "openhealth",
    "oxi-717",
    "oxi-717.github.io",
    "ptylon",
    "ragflow",
    "telegram-bot-tester",
}

SECRET_FILENAMES = re.compile(
    r"(^|/)(\.env(\..*)?|[^/]*\.(pem|key|p12|pfx|jks)|id_rsa[^/]*|service-account[^/]*\.json)$"
)

INPUT_ERRORS = (OSError, ValueError, RecursionError, subprocess.CalledProcessError)


class SafeArgumentParser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        self.exit(2, "FAIL: [invalid arguments]\n")


def git(*args: str) -> bytes:
    return subprocess.run(
        ["git", "--no-replace-objects", *args], cwd=ROOT, check=True, capture_output=True
    ).stdout


def rules(value: str) -> Iterator[str]:
    for rule, pattern in PATTERNS:
        if pattern.search(value):
            yield rule
    if any(
        match[1].rstrip(".").lower().removesuffix(".git") not in PUBLIC_REPOS
        for match in SIBLING_REPO_REF.finditer(value)
    ):
        yield "sibling-repo-ref"


def report(rule: str, source: str) -> None:
    print(f"FAIL: [{rule}] {source}", file=sys.stderr)


def scan(value: str, source: str) -> bool:
    findings = list(rules(value))
    for rule in findings:
        report(rule, source)
    return bool(findings)


def scan_tracked() -> bool:
    paths = git("ls-files", "--cached", "--full-name", "-z").split(b"\0")[:-1]
    failed = False
    for index, entry in enumerate(paths, 1):
        rel = os.fsdecode(entry)
        source = f"tracked file #{index}"
        if SECRET_FILENAMES.search(rel):
            report("secret-like filename", source)
            failed = True
        failed |= scan(rel, f"{source} path")
        path = ROOT / rel
        try:
            mode = path.lstat().st_mode
            if stat.S_ISLNK(mode):
                failed |= scan(os.readlink(path), f"{source} symlink target")
                continue
            if not stat.S_ISREG(mode):
                raise ValueError
            raw = path.read_bytes()
        except (OSError, ValueError):
            report("unreadable input", source)
            failed = True
            continue
        if b"\0" not in raw[:8192]:
            failed |= scan(raw.decode("utf-8", errors="replace"), source)
    if not failed:
        print(f"OK: {len(paths)} tracked files clean")
    return failed


def scan_range(span: str) -> bool:
    endpoints = span.split("..")
    if len(endpoints) != 2 or any(not part or part.startswith("-") for part in endpoints):
        raise ValueError
    if git("rev-parse", "--is-shallow-repository").strip() != b"false":
        raise ValueError
    base, head = (
        git("rev-parse", "--verify", "--end-of-options", f"{part}^{{commit}}").decode().strip()
        for part in endpoints
    )
    messages = git("log", "-z", "--format=%B", f"{base}..{head}", "--").split(b"\0")[:-1]
    failed = False
    for index, message in enumerate(messages, 1):
        failed |= scan(message.decode("utf-8"), f"commit message #{index}")
    return failed


def unique_keys(pairs: list[tuple[str, object]]) -> dict[str, object]:
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError
        result[key] = value
    return result


def reject_json_constant(value: str) -> None:
    raise ValueError


def read_text(path: Path) -> str:
    value = path.read_text(encoding="utf-8")
    if "\0" in value:
        raise ValueError
    return value


def scan_pr(path: Path) -> bool:
    event = json.loads(
        read_text(path), object_pairs_hook=unique_keys, parse_constant=reject_json_constant
    )
    pr = event.get("pull_request") if isinstance(event, dict) else None
    if not isinstance(pr, dict) or not {"title", "body"} <= pr.keys():
        raise ValueError
    title, body = pr["title"], pr["body"]
    if not isinstance(title, str) or (body is not None and not isinstance(body, str)):
        raise ValueError
    failed = scan(title, "PR title")
    if body is not None:
        failed |= scan(body, "PR body")
    return failed


def main() -> int:
    parser = SafeArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--git-range", metavar="BASE..HEAD")
    parser.add_argument("--text-file", type=Path, metavar="PATH")
    parser.add_argument("--pr-metadata", type=Path, metavar="PATH")
    args = parser.parse_args()

    if all(value is None for value in vars(args).values()):
        try:
            return int(scan_tracked())
        except INPUT_ERRORS:
            report("unreadable input", "tracked files")
            return 1

    failed = False
    for source, value, check in (
        ("Git range", args.git_range, scan_range),
        ("text file", args.text_file, lambda path: scan(read_text(path), "text file")),
        ("PR event", args.pr_metadata, scan_pr),
    ):
        if value is not None:
            try:
                failed |= check(value)
            except INPUT_ERRORS:
                report("invalid or unavailable input", source)
                failed = True
    if not failed:
        print("OK: publication inputs clean")
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
