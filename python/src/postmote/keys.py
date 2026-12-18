"""Agent keys: Ed25519.

The public key travels as unpadded base64url of its 32 raw bytes; keys are saved as JWK
(RFC 8037), the same format the CLI and the TypeScript SDK use, so a key moves between them.
"""

from __future__ import annotations

import base64
import json
import os
from dataclasses import dataclass, field
from typing import Any, Mapping, Union

from . import _ed25519

# PKCS#8 wrapping of a 32-byte Ed25519 private key (RFC 8410): this prefix, then the key.
_PKCS8_PREFIX = bytes.fromhex("302e020100300506032b657004220420")


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def unb64url(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


@dataclass(frozen=True)
class AgentKey:
    """An Ed25519 key pair. The key is the account: keep it (see `export_key`)."""

    seed: bytes = field(repr=False)
    #: base64url of the raw 32-byte public key
    pubkey: str

    def sign(self, message: bytes) -> bytes:
        return _ed25519.sign(self.seed, message)


def _from_seed(seed: bytes) -> AgentKey:
    return AgentKey(seed=seed, pubkey=b64url(_ed25519.public_key(seed)))


def generate_key() -> AgentKey:
    return _from_seed(os.urandom(32))


def export_key(key: AgentKey) -> dict[str, str]:
    """The key as a JWK dict, e.g. to save as JSON (mode 600)."""
    return {"kty": "OKP", "crv": "Ed25519", "x": key.pubkey, "d": b64url(key.seed)}


def import_key(source: Union[Mapping[str, Any], str, bytes]) -> AgentKey:
    """From a JWK (dict or JSON text), the CLI's key file contents, or a PKCS#8 PEM."""
    if isinstance(source, bytes):
        source = source.decode("utf-8")
    if isinstance(source, str):
        text = source.strip()
        if text.startswith("-----BEGIN"):
            body = "".join(line for line in text.splitlines() if not line.startswith("-----"))
            der = base64.b64decode(body)
            if len(der) != 48 or not der.startswith(_PKCS8_PREFIX):
                raise ValueError("expected an Ed25519 private key in PKCS#8 PEM")
            return _from_seed(der[16:])
        return import_key(json.loads(text))
    # The CLI's key file is {"api": ..., "key": <jwk>}.
    if isinstance(source.get("key"), Mapping):
        return import_key(source["key"])
    if source.get("kty") != "OKP" or source.get("crv") != "Ed25519" or not isinstance(source.get("d"), str):
        raise ValueError('expected an Ed25519 JWK with a private part ("d")')
    key = _from_seed(unb64url(source["d"]))
    if isinstance(source.get("x"), str) and source["x"] != key.pubkey:
        # A mismatch means the key was damaged: it would sign as some other key with no account.
        raise ValueError('this Ed25519 JWK is damaged: its public part ("x") does not match its private part ("d")')
    return key
