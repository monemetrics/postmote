"""Request signing: HTTP Message Signatures (RFC 9421) with Ed25519.

The profile the API accepts: covered components "@method" "@target-uri", plus "content-digest"
when there is a body; parameters created, nonce, keyid = "ed25519:<base64url public key>".
"""

from __future__ import annotations

import base64
import hashlib
import os
import time
from typing import Optional

from .keys import AgentKey, b64url


def content_digest(body: bytes) -> str:
    return "sha-256=:" + base64.b64encode(hashlib.sha256(body).digest()).decode("ascii") + ":"


def _quote(text: str) -> str:
    return '"' + text.replace("\\", "\\\\").replace('"', '\\"') + '"'


def sign_request(method: str, url: str, key: AgentKey, body: Optional[bytes] = None,
                 created: Optional[int] = None, nonce: Optional[str] = None) -> dict[str, str]:
    """Headers to add to the request. `url` must be exactly the absolute URL that is sent."""
    headers: dict[str, str] = {}
    components = [("@method", method.upper()), ("@target-uri", url)]
    if body:
        headers["content-digest"] = content_digest(body)
        components.append(("content-digest", headers["content-digest"]))
    params = (
        "(" + " ".join(_quote(name) for name, _ in components) + ")"
        + f";created={int(time.time()) if created is None else created}"
        + f";nonce={_quote(b64url(os.urandom(16)) if nonce is None else nonce)}"
        + f";keyid={_quote('ed25519:' + key.pubkey)}"
    )
    base = "\n".join([*(f'"{name}": {value}' for name, value in components), f'"@signature-params": {params}'])
    headers["signature-input"] = f"sig1={params}"
    headers["signature"] = "sig1=:" + base64.b64encode(key.sign(base.encode("utf-8"))).decode("ascii") + ":"
    return headers
