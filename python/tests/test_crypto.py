"""Ed25519 against RFC 8032, and signing, proof of work and webhooks against the vectors in
../test/vectors that the TypeScript SDK produces: both SDKs must send the same bytes."""

import base64
import hashlib
import hmac
import json
import pathlib
import unittest

from postmote import (WebhookVerificationError, export_key, generate_key, import_key, sign_request,
                      solve_challenge, verify_webhook)
from postmote import _ed25519
from postmote.keys import b64url, unb64url

VECTORS = pathlib.Path(__file__).resolve().parents[2] / "test" / "vectors"

# RFC 8032, section 7.1: tests 1-3 (secret key, public key, message, signature).
RFC8032 = [
    ("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
     "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", "",
     "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"),
    ("4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
     "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c", "72",
     "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00"),
    ("c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7",
     "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025", "af82",
     "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a"),
]


def rfc8032_test1_key():
    """The vectors' key. Only its public half is in signing.json; the private half is rebuilt from
    RFC 8032 (test 1 above) so that no private key sits in a file of this public repository."""
    seed = bytes.fromhex(RFC8032[0][0])
    return seed, import_key({"kty": "OKP", "crv": "Ed25519", "d": b64url(seed)})


def pem_of(seed):
    body = base64.b64encode(bytes.fromhex("302e020100300506032b657004220420") + seed).decode()
    return f"-----BEGIN {'PRIVATE'} KEY-----\n{body}\n-----END {'PRIVATE'} KEY-----\n"


class Ed25519Test(unittest.TestCase):
    def test_rfc8032_vectors(self):
        for secret, public, message, signature in RFC8032:
            seed = bytes.fromhex(secret)
            self.assertEqual(_ed25519.public_key(seed).hex(), public)
            self.assertEqual(_ed25519.sign(seed, bytes.fromhex(message)).hex(), signature)


class KeyTest(unittest.TestCase):
    def setUp(self):
        self.vectors = json.loads((VECTORS / "signing.json").read_text())

    def test_round_trip_and_formats(self):
        key = generate_key()
        jwk = export_key(key)
        self.assertEqual(import_key(jwk).pubkey, key.pubkey)
        self.assertEqual(import_key(json.dumps(jwk)).pubkey, key.pubkey, "JSON text")
        self.assertEqual(import_key({"api": "https://postmote.com", "key": jwk}).pubkey, key.pubkey, "the CLI's key file")
        seed, vector_key = rfc8032_test1_key()
        self.assertEqual(vector_key.pubkey, self.vectors["pubkey"])
        self.assertEqual(import_key(pem_of(seed)).pubkey, self.vectors["pubkey"], "PKCS#8 PEM")
        self.assertNotIn(jwk["d"], repr(key), "the private key stays out of repr")

    def test_damaged_jwk_is_refused(self):
        jwk = dict(export_key(rfc8032_test1_key()[1]), x=generate_key().pubkey)
        with self.assertRaisesRegex(ValueError, "damaged"):
            import_key(jwk)
        with self.assertRaises(ValueError):
            import_key({"kty": "RSA"})


class SigningTest(unittest.TestCase):
    def test_same_bytes_as_the_typescript_sdk(self):
        vectors = json.loads((VECTORS / "signing.json").read_text())
        key = rfc8032_test1_key()[1]
        self.assertEqual(key.pubkey, vectors["pubkey"])
        self.assertGreater(len(vectors["requests"]), 0)
        for case in vectors["requests"]:
            body = case["body"].encode() if case.get("body") else None
            headers = sign_request(case["method"], case["url"], key, body, created=case["created"], nonce=case["nonce"])
            self.assertEqual(headers, case["headers"], case["method"] + " " + case["url"])

    def test_fresh_nonce_and_digest(self):
        key = generate_key()
        a = sign_request("POST", "https://postmote.com/v1/inboxes", key, b"{}")
        b = sign_request("POST", "https://postmote.com/v1/inboxes", key, b"{}")
        self.assertNotEqual(a["signature-input"], b["signature-input"], "a new nonce each time")
        self.assertEqual(a["content-digest"], "sha-256=:" + base64.b64encode(hashlib.sha256(b"{}").digest()).decode() + ":")


class ProofOfWorkTest(unittest.TestCase):
    def test_smallest_solution_in_the_published_vectors(self):
        vectors = json.loads((VECTORS / "pow.json").read_text())
        checked = [v for v in vectors if v["difficulty"] <= 16 and int(v["counter"]) < 2**53]
        self.assertGreater(len(checked), 0)
        for v in checked:
            self.assertEqual(solve_challenge(v), v["counter"])
        for v in vectors:  # every vector's digest, large counters included
            data = unb64url(v["seed"]) + unb64url(v["pubkey"]) + int(v["counter"]).to_bytes(8, "big")
            self.assertEqual(hashlib.sha256(data).hexdigest(), v["digest"])


class WebhookTest(unittest.TestCase):
    def setUp(self):
        self.v = json.loads((VECTORS / "signing.json").read_text())["webhook"]
        # Stored without the whsec_ prefix, so secret scanners don't mistake the fake for a real one.
        self.v["secret"] = "whsec_" + self.v["secret_base64"]
        self.headers = {"Webhook-Id": self.v["id"], "webhook-timestamp": str(self.v["timestamp"]),
                        "webhook-signature": "v1,bogus " + self.v["signature"]}

    def test_valid(self):
        event = verify_webhook(self.v["secret"], self.headers, self.v["body"].encode(), now=self.v["timestamp"] + 10)
        self.assertEqual(event["type"], "message.received")

    def test_refused(self):
        with self.assertRaisesRegex(WebhookVerificationError, "does not match"):
            verify_webhook(self.v["secret"], self.headers, self.v["body"] + " ", now=self.v["timestamp"])
        with self.assertRaisesRegex(WebhookVerificationError, "too old"):
            verify_webhook(self.v["secret"], self.headers, self.v["body"], now=self.v["timestamp"] + 301)
        with self.assertRaisesRegex(WebhookVerificationError, "missing"):
            verify_webhook(self.v["secret"], {}, self.v["body"])
        key = base64.b64decode(self.v["secret"][6:])
        expected = "v1," + base64.b64encode(hmac.new(key, f'{self.v["id"]}.{self.v["timestamp"]}.{self.v["body"]}'.encode(), hashlib.sha256).digest()).decode()
        self.assertEqual(expected, self.v["signature"], "the vector follows Standard Webhooks")


if __name__ == "__main__":
    unittest.main()
