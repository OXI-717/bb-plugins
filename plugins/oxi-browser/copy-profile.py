#!/usr/bin/env python3
"""Copy a closed Chromium profile into BrowserOS native profiles; never move it."""
import argparse
from contextlib import closing
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import sqlite3
import subprocess
import tempfile
import uuid


PORTABLE = {"History", "History-journal", "History-wal", "History-shm",
            "Bookmarks", "Bookmarks.bak", "Favicons", "Favicons-journal"}
CACHES = {"Cache", "Code Cache", "GPUCache", "GrShaderCache", "DawnGraphiteCache",
          "DawnWebGPUCache", "ShaderCache", "Crashpad", "BrowserMetrics"}


def closed(root):
    lock = root / "SingletonLock"
    if lock.is_symlink():
        host, pid = os.readlink(lock).rsplit("-", 1)
        if host != socket.gethostname():
            raise ValueError("Profile lock belongs to another host")
        try:
            os.kill(int(pid), 0)
        except ProcessLookupError:
            pass  # Preserve the stale lock in the original profile.
        else:
            raise ValueError("Browser is still running")
    elif lock.exists():
        raise ValueError("Unrecognized browser lock")
    rows = subprocess.run(["ps", "-axo", "comm=,args="], capture_output=True,
                          text=True, check=True, timeout=10).stdout.splitlines()
    for row in rows:
        if row.startswith("/Applications/") and str(root) in row:
            raise ValueError("Browser process still uses profile")
        if row.startswith("/Applications/BrowserOS neo.app/Contents/MacOS/") and root.name == "BrowserClaw":
            raise ValueError("BrowserOS is still running")


def regular_tree(root):
    if root.is_symlink() or not root.is_dir():
        raise ValueError("Expected a real profile directory")
    for path in root.rglob("*"):
        if path.is_symlink() or not (path.is_dir() or path.is_file()):
            raise ValueError("Profile contains a link or special file")


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def history(path):
    if not (path / "History").is_file():
        return None
    with closing(sqlite3.connect((path / "History").as_uri() + "?mode=ro", uri=True, timeout=2)) as db:
        urls, latest = db.execute("select count(*),max(last_visit_time) from urls").fetchone()
        visits = db.execute("select count(*) from visits").fetchone()[0]
    return {"urls": urls, "visits": visits, "latest": latest}


def atomic_json(path, value):
    fd, temp = tempfile.mkstemp(prefix=path.name + ".", dir=path.parent)
    try:
        with os.fdopen(fd, "w") as out:
            json.dump(value, out, ensure_ascii=False)
            out.flush()
            os.fsync(out.fileno())
        os.replace(temp, path)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def migrate(source, destination, name, portable=False, apply=False):
    source, destination = source.absolute(), destination.absolute()
    regular_tree(source)
    closed(source.parent)
    closed(destination)
    versions = [root / "Last Version" for root in (source.parent, destination)]
    if not portable and all(path.is_file() for path in versions):
        major = [int(path.read_text().strip().split(".")[0]) for path in versions]
        if major[0] > major[1]:
            raise ValueError("Newer source Chromium requires --portable")
    if destination.is_symlink() or not destination.is_dir():
        raise ValueError("Expected an existing BrowserOS data directory")
    state_path = destination / "Local State"
    if state_path.is_symlink() or not state_path.is_file():
        raise ValueError("Expected regular Local State")
    before = state_path.read_bytes()
    state = json.loads(before)
    profile = state.setdefault("profile", {})
    cache = profile.setdefault("info_cache", {})
    if not name.strip() or any(v.get("name") == name for v in cache.values()):
        raise ValueError("Empty or already registered profile name")
    number = 1
    while f"Profile {number}" in cache or (destination / f"Profile {number}").exists():
        number += 1
    directory = f"Profile {number}"
    proof = history(source)
    result = {"name": name, "directory": directory, "mode": "portable" if portable else "full",
              "history": proof, "applied": False, "source_preserved": True}
    if not apply:
        return result
    # Serialize operators; never touch Chromium's own lock or existing profiles.
    with (destination / ".oxi-profile-copy.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        closed(source.parent)
        closed(destination)
        if state_path.read_bytes() != before:
            raise ValueError("Browser metadata changed during preflight")
        backup = destination / "ProfileMigrationBackups" / uuid.uuid4().hex
        backup.mkdir(parents=True, mode=0o700)
        os.chmod(backup.parent, 0o700)
        (backup / "Local State").write_bytes(before)
        os.chmod(backup / "Local State", 0o600)
        stage = destination / ("ProfileCopy-" + uuid.uuid4().hex)
        if portable:
            stage.mkdir(mode=0o700)
            for item in PORTABLE:
                if (source / item).is_file():
                    shutil.copy2(source / item, stage / item)
        else:
            shutil.copytree(source, stage, ignore=shutil.ignore_patterns(*CACHES))
            os.chmod(stage, 0o700)
        prefs_path = stage / "Preferences"
        prefs = json.loads(prefs_path.read_text()) if prefs_path.exists() else {}
        prefs.setdefault("profile", {}).update(name=name, using_default_name=False)
        atomic_json(prefs_path, prefs)
        if history(stage) != proof or history(source) != proof:
            raise ValueError("History changed or copy mismatch; staging retained")
        for item in ("History", "Bookmarks"):
            if (source / item).is_file() and digest(source / item) != digest(stage / item):
                raise ValueError("Copied data hash mismatch; staging retained")
        closed(source.parent)
        closed(destination)
        if state_path.read_bytes() != before:
            raise ValueError("Browser metadata changed; staging retained")
        entry = {}
        entry.update(name=name, shortcut_name=name, is_using_default_name=False, is_ephemeral=False)
        cache[directory] = entry
        profile.setdefault("profiles_order", list(cache)[:-1]).append(directory)
        stage.rename(destination / directory)
        atomic_json(state_path, state)
        result.update(applied=True, backup=str(backup))
        atomic_json(backup / "receipt.json", result)
        return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="Source profile directory, e.g. Default")
    parser.add_argument("destination", type=Path, help="BrowserOS user data root")
    parser.add_argument("name")
    parser.add_argument("--portable", action="store_true", help="Only history/bookmarks/favicons, for newer source Chromium")
    parser.add_argument("--apply", action="store_true", help="Default is preflight only")
    args = parser.parse_args()
    print(json.dumps(migrate(args.source, args.destination, args.name, args.portable, args.apply)))
