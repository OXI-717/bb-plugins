import importlib.util
from contextlib import closing
import json
import os
from pathlib import Path
import socket
import sqlite3
import tempfile
import unittest


spec = importlib.util.spec_from_file_location("copy_profile", Path(__file__).with_name("copy-profile.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class CopyProfileTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.source = self.root / "Chrome" / "Default"
        self.dest = self.root / "BrowserClaw"
        self.source.mkdir(parents=True)
        self.dest.mkdir()
        self.state = {"other": {"keep": True}, "profile": {"info_cache": {"Default": {"name": "User"}}, "profiles_order": ["Default"]}}
        (self.dest / "Local State").write_text(json.dumps(self.state))
        (self.source / "Preferences").write_text('{"profile":{"name":"Old"},"unchanged":true}')
        (self.source / "Bookmarks").write_text('{"roots":{}}')
        (self.source / "Cookies").write_text("synthetic opaque fixture")
        with closing(sqlite3.connect(self.source / "History")) as db:
            db.executescript("create table urls(last_visit_time integer); insert into urls values (123); create table visits(id integer); insert into visits values (1);")
            db.commit()

    def test_copy_preserves_source_existing_state_and_backup(self):
        before = {p.name: p.read_bytes() for p in self.source.iterdir()}
        self.assertFalse(module.migrate(self.source, self.dest, "Example")["applied"])
        self.assertFalse((self.dest / "Profile 1").exists())
        result = module.migrate(self.source, self.dest, "Example", apply=True)
        self.assertEqual(result["history"], {"urls": 1, "visits": 1, "latest": 123})
        self.assertEqual(before, {p.name: p.read_bytes() for p in self.source.iterdir()})
        updated = json.loads((self.dest / "Local State").read_text())
        self.assertEqual(updated["other"], self.state["other"])
        self.assertEqual(updated["profile"]["info_cache"]["Default"], {"name": "User"})
        self.assertEqual(updated["profile"]["profiles_order"], ["Default", "Profile 1"])
        self.assertEqual(json.loads((Path(result["backup"]) / "Local State").read_text()), self.state)
        self.assertTrue((self.dest / "Profile 1" / "Cookies").is_file())
        with self.assertRaisesRegex(ValueError, "already registered"):
            module.migrate(self.source, self.dest, "Example", apply=True)

    def test_newer_source_requires_portable_and_omits_auth_settings(self):
        (self.source.parent / "Last Version").write_text("200.0")
        (self.dest / "Last Version").write_text("199.0")
        with self.assertRaisesRegex(ValueError, "requires --portable"):
            module.migrate(self.source, self.dest, "Example", apply=True)
        module.migrate(self.source, self.dest, "Example", portable=True, apply=True)
        copied = self.dest / "Profile 1"
        self.assertFalse((copied / "Cookies").exists())
        self.assertNotIn("unchanged", json.loads((copied / "Preferences").read_text()))
        self.assertEqual(module.history(copied), module.history(self.source))

    def test_live_lock_and_symlink_refused(self):
        lock = self.dest / "SingletonLock"
        lock.symlink_to(f"{socket.gethostname()}-{os.getpid()}")
        with self.assertRaisesRegex(ValueError, "still running"):
            module.migrate(self.source, self.dest, "Example", apply=True)
        lock.unlink()
        (self.source / "linked").symlink_to(self.source / "Bookmarks")
        with self.assertRaisesRegex(ValueError, "link or special"):
            module.migrate(self.source, self.dest, "Example", apply=True)
        self.assertEqual(json.loads((self.dest / "Local State").read_text()), self.state)


if __name__ == "__main__":
    unittest.main()
