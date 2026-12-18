"""Against a running server, when POSTMOTE_TEST_API_URL is set (e.g. a local botmail on :8890).
Creates a real sandbox account and inbox there."""

import os
import time
import unittest

from postmote import Postmote, PostmoteError

API = os.environ.get("POSTMOTE_TEST_API_URL")


@unittest.skipUnless(API, "set POSTMOTE_TEST_API_URL to run against a server")
class LiveTest(unittest.TestCase):
    def test_sign_up_create_inbox_wait(self):
        pm = Postmote(base_url=API)
        started = time.monotonic()
        created = pm.signup()
        self.assertEqual(created["state"], "sandbox")
        self.assertLess(time.monotonic() - started, 60, "proof of work in reasonable time")
        self.assertEqual(pm.signup()["id"], created["id"], "signing up again is harmless")

        inbox = pm.create_inbox()
        self.assertIn("@", inbox["address"])
        self.assertTrue(inbox["claim"]["claim_url"], "a sandbox's inbox comes with a claim link")
        self.assertEqual([i["id"] for i in pm.inboxes()], [inbox["id"]])
        self.assertEqual(pm.get_inbox(inbox["id"])["address"], inbox["address"])
        self.assertEqual(pm.list_messages(inbox["id"]).items, [])
        self.assertIsNone(pm.wait(inbox["id"], timeout=1, from_="example.com"))
        self.assertTrue(pm.create_claim()["claim_url"])
        self.assertEqual(pm.account()["usage"]["inboxes"], 1)

        with self.assertRaises(PostmoteError) as caught:
            pm.create_inbox()
        self.assertEqual(caught.exception.code, "inbox_limit")
        self.assertTrue(caught.exception.next)


if __name__ == "__main__":
    unittest.main()
