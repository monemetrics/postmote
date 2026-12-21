"""Packaging: version in step, no dependencies, credentials shared with the CLI."""

import json
import os
import pathlib
import re
import stat
import tempfile
import unittest

from postmote import VERSION, Postmote, key_file_path, load_or_create_key
from postmote.client import _parse_event_stream

ROOT = pathlib.Path(__file__).resolve().parents[1]


class PackageTest(unittest.TestCase):
    def test_version_and_no_dependencies(self):
        pyproject = (ROOT / "pyproject.toml").read_text()
        self.assertEqual(re.search(r'^version = "([^"]+)"', pyproject, re.M).group(1), VERSION)
        self.assertRegex(pyproject, r"(?m)^dependencies = \[\]$")

    def test_base_url_must_be_an_origin(self):
        self.assertEqual(Postmote(base_url="https://postmote.com/").base_url, "https://postmote.com")
        with self.assertRaises(ValueError):
            Postmote(base_url="https://postmote.com/v1")


class CredentialsTest(unittest.TestCase):
    def test_same_paths_as_the_cli(self):
        env = {"HOME": "/home/a"}
        self.assertEqual(key_file_path("https://postmote.com", {"XDG_CONFIG_HOME": "/x"}), "/x/postmote/postmote.com.json")
        self.assertEqual(key_file_path("http://localhost:8890", {"POSTMOTE_HOME": "/k"}), "/k/localhost_8890.json")
        self.assertEqual(key_file_path("https://postmote.com", {"POSTMOTE_KEY_FILE": "/f.json", **env}), "/f.json")

    def test_created_once_private_and_reused(self):
        with tempfile.TemporaryDirectory() as home:
            env = {"POSTMOTE_HOME": os.path.join(home, "pm")}
            key, path = load_or_create_key("https://postmote.com", env)
            again, _ = load_or_create_key("https://postmote.com", env)
            self.assertEqual(again.pubkey, key.pubkey)
            self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
            saved = json.loads(pathlib.Path(path).read_text())
            self.assertEqual((saved["api"], saved["pubkey"], saved["key"]["x"]), ("https://postmote.com", key.pubkey, key.pubkey))
            inline, none = load_or_create_key("https://postmote.com", {"POSTMOTE_KEY": json.dumps(saved["key"]), **env})
            self.assertEqual((inline.pubkey, none), (key.pubkey, None))


class EventStreamTest(unittest.TestCase):
    def test_parser(self):
        lines = [b": connected\n", b"\n", b"event: message.received\n", b"id: m1\n", b'data: {"id":"m1"}\n', b"\n",
                 b": keep-alive\n", b"\n", b"event: error\r\n", b"data: a\r\n", b"data: b\r\n", b"\r\n"]
        self.assertEqual(list(_parse_event_stream(lines)), [("message.received", "m1", '{"id":"m1"}'), ("error", None, "a\nb")])


if __name__ == "__main__":
    unittest.main()


class DomainCallsTest(unittest.TestCase):
    def test_paths_and_bodies(self):
        calls = []

        class Recording(Postmote):
            def request(self, method, path, body=None, query=None, **options):
                calls.append((method, path, body))
                return {"domains": [{"id": "d1"}]} if path == "/v1/domains" and method == "GET" else {"id": "x"}

        pm = Recording(base_url="https://postmote.test")
        self.assertEqual(pm.list_domains(), [{"id": "d1"}])
        pm.add_domain("agents.acme.test")
        pm.get_domain("a/b")
        pm.check_domain("d1")
        pm.create_inbox(local_part="support", domain="agents.acme.test")
        self.assertEqual(calls, [
            ("GET", "/v1/domains", None),
            ("POST", "/v1/domains", {"name": "agents.acme.test"}),
            ("GET", "/v1/domains/a%2Fb", None),
            ("POST", "/v1/domains/d1/check", None),
            ("POST", "/v1/inboxes", {"local_part": "support", "domain": "agents.acme.test"}),
        ])
