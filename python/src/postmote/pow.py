"""Proof of work for sign-up.

Find `counter` such that SHA-256(seed[16] || pubkey[32] || counter[u64 big-endian]) starts with
`difficulty` zero bits. About 2**difficulty hashes; 20 bits take a second or two in Python.
"""

from __future__ import annotations

import hashlib
from typing import Any, Mapping

from .keys import unb64url


def solve_challenge(challenge: Mapping[str, Any]) -> str:
    """The counter, as a decimal string, for a challenge from POST /v1/challenges."""
    seed, pubkey = unb64url(challenge["seed"]), unb64url(challenge["pubkey"])
    if len(seed) != 16 or len(pubkey) != 32:
        raise ValueError("malformed challenge")
    base = hashlib.sha256(seed + pubkey)
    limit = 1 << (256 - int(challenge["difficulty"]))
    counter = 0
    while True:
        h = base.copy()
        h.update((counter & 0xFFFFFFFFFFFFFFFF).to_bytes(8, "big"))
        if int.from_bytes(h.digest(), "big") < limit:
            return str(counter)
        counter += 1
