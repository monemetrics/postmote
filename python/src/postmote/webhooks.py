"""Checking that a webhook POST came from postmote (Standard Webhooks signatures)."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time
from typing import Any, Mapping, Optional, Union


class WebhookVerificationError(Exception):
    pass


def _header(headers: Mapping[str, Any], name: str) -> Optional[str]:
    for key, value in headers.items():
        if key.lower() == name:
            return value[0] if isinstance(value, (list, tuple)) else value
    return None


def verify_webhook(secret: str, headers: Mapping[str, Any], body: Union[str, bytes],
                   tolerance_seconds: int = 300, now: Optional[float] = None) -> dict[str, Any]:
    """Verify and parse a webhook. Pass the raw body exactly as received (not re-serialised JSON).

    Raises WebhookVerificationError if the signature is wrong or the timestamp is more than
    `tolerance_seconds` away from now (replays).
    """
    webhook_id = _header(headers, "webhook-id")
    timestamp = _header(headers, "webhook-timestamp")
    signatures = _header(headers, "webhook-signature")
    if not webhook_id or not timestamp or not signatures:
        raise WebhookVerificationError("missing webhook-id, webhook-timestamp or webhook-signature")
    try:
        seconds = int(timestamp)
    except ValueError:
        raise WebhookVerificationError("webhook timestamp is too old or in the future") from None
    if abs(int(time.time() if now is None else now) - seconds) > tolerance_seconds:
        raise WebhookVerificationError("webhook timestamp is too old or in the future")
    text = body if isinstance(body, str) else body.decode("utf-8")
    key = base64.b64decode(secret[len("whsec_"):] if secret.startswith("whsec_") else secret)
    digest = hmac.new(key, f"{webhook_id}.{seconds}.{text}".encode("utf-8"), hashlib.sha256).digest()
    expected = "v1," + base64.b64encode(digest).decode("ascii")
    if not any(hmac.compare_digest(candidate, expected) for candidate in signatures.split(" ")):
        raise WebhookVerificationError("webhook signature does not match")
    return json.loads(text)
