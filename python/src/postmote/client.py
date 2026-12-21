"""The postmote client. Every call is signed with the agent key; there are no tokens.

Synchronous, standard library only (urllib). Responses are the API's JSON as plain dicts, with
the same field names as https://postmote.com/openapi.json.
"""

from __future__ import annotations

import json
import math
import os
import socket
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from typing import Any, Dict, Generic, Iterator, List, Mapping, Optional, Sequence, TypeVar, Union
from urllib.parse import quote, urlencode, urlsplit

from .credentials import load_or_create_key
from .errors import PostmoteError
from .keys import AgentKey, generate_key
from .pow import solve_challenge
from .signing import sign_request
from .version import VERSION

DEFAULT_BASE_URL = "https://postmote.com"
#: The server holds one wait for at most this long.
MAX_WAIT_SECONDS = 120
#: How far before the last message's time a stream resumes when that message is gone.
_RESUME_MARGIN = timedelta(seconds=60)
#: The event stream sends a comment every 15 s; this long without a byte means it is dead.
_STREAM_IDLE_SECONDS = 60
_RETRYABLE = {429, 502, 503, 504}

Json = Dict[str, Any]
T = TypeVar("T")


@dataclass
class Page(Generic[T]):
    items: List[T]
    next_cursor: Optional[str]


def _iso(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _since(value: Union[str, datetime, None]) -> Optional[str]:
    return _iso(value) if isinstance(value, datetime) else value


def _path(*parts: str) -> str:
    return "/".join(quote(part, safe="") for part in parts)


class Postmote:
    """A postmote agent.

    `key` defaults to a fresh key, which `signup()` turns into an account: keep it (`export_key`),
    it is the account. `Postmote.from_key_file()` shares the CLI's saved key instead.
    """

    def __init__(self, key: Optional[AgentKey] = None, base_url: str = DEFAULT_BASE_URL,
                 retries: int = 3, user_agent: Optional[str] = None, timeout: float = 30.0) -> None:
        parts = urlsplit(base_url)
        if not parts.scheme or not parts.netloc or parts.path not in ("", "/") or parts.query:
            raise ValueError("base_url must be an origin, without a path")
        self.base_url = f"{parts.scheme}://{parts.netloc}"
        self.key = key or generate_key()
        self.retries = max(1, retries)
        self.user_agent = user_agent or f"postmote-python/{VERSION}"
        self.timeout = timeout
        #: Server clock minus ours, in seconds, learned from a stale_signature answer.
        self._clock_offset = 0

    @classmethod
    def from_key_file(cls, base_url: Optional[str] = None, **options: Any) -> "Postmote":
        """The key the CLI uses ($POSTMOTE_KEY, else ~/.config/postmote/<host>.json), created if missing.

        `base_url` defaults to $POSTMOTE_API_URL, else https://postmote.com. Call `signup()` next:
        it is harmless when the key already has an account.
        """
        base_url = base_url or os.environ.get("POSTMOTE_API_URL") or os.environ.get("BOTMAIL_API_URL") or DEFAULT_BASE_URL
        key, _ = load_or_create_key(base_url.rstrip("/"))
        return cls(key=key, base_url=base_url, **options)

    # ── accounts ──────────────────────────────────────────────────────────────

    def signup(self) -> Json:
        """Turn this key into a sandbox account: fetch a proof-of-work challenge, solve it (a second
        or two), create the account. Calling it again for a key that has an account is harmless."""
        for attempt in range(1, 4):
            challenge = self.request("POST", "/v1/challenges", body={"pubkey": self.key.pubkey, "scope": "create_account"},
                                     signed=False, idempotent=True)
            counter = solve_challenge(challenge)
            try:
                return self.request("POST", "/v1/accounts", body={"challenge": challenge, "counter": counter})
            except PostmoteError as err:
                # An earlier attempt may have got through before its answer was lost.
                if err.code in ("key_exists", "challenge_used"):
                    return self.account()
                if err.code not in ("difficulty_increased", "challenge_expired", "invalid_challenge") or attempt >= 3:
                    raise
        raise AssertionError("unreachable")

    def account(self) -> Json:
        return self.request("GET", "/v1/account", idempotent=True)

    # ── humans ────────────────────────────────────────────────────────────────

    def create_claim(self) -> Json:
        """A link for a human to claim this sandbox account: show them `claim_url` and `code`."""
        return self.request("POST", "/v1/claims")

    def create_link_request(self, label: Optional[str] = None) -> Json:
        """Ask a human to let this key into their account (a new agent, or recovery). Poll
        `link_request_status()` for the decision. The key must not have an account."""
        return self.request("POST", "/v1/link-requests", body={"label": label} if label else {})

    def link_request_status(self) -> Json:
        return self.request("GET", "/v1/link-requests/latest", idempotent=True)

    def list_keys(self) -> List[Json]:
        return self.request("GET", "/v1/keys", idempotent=True)["keys"]

    def add_key(self, pubkey: str, scopes: Optional[Sequence[str]] = None, label: Optional[str] = None) -> Json:
        """Needs the account:admin scope."""
        body: Json = {"pubkey": pubkey}
        if scopes is not None:
            body["scopes"] = list(scopes)
        if label is not None:
            body["label"] = label
        return self.request("POST", "/v1/keys", body=body)

    def revoke_key(self, key_id: str) -> None:
        """Needs the account:admin scope. Takes effect on the key's next request."""
        self.request("DELETE", "/v1/keys/" + _path(key_id))

    # ── webhooks ──────────────────────────────────────────────────────────────

    def create_webhook(self, url: str, events: Optional[Sequence[str]] = None) -> Json:
        """Have events POSTed to `url` (public https). Keep the returned `secret`: it is shown only
        now, and `verify_webhook` needs it. Default: every event."""
        body: Json = {"url": url}
        if events is not None:
            body["events"] = list(events)
        return self.request("POST", "/v1/webhooks", body=body)

    def list_webhooks(self) -> List[Json]:
        return self.request("GET", "/v1/webhooks", idempotent=True)["webhooks"]

    def delete_webhook(self, webhook_id: str) -> None:
        self.request("DELETE", "/v1/webhooks/" + _path(webhook_id))

    def test_webhook(self, webhook_id: str) -> Json:
        """Sends a `webhook.test` event now, and turns a disabled webhook back on."""
        return self.request("POST", f"/v1/webhooks/{_path(webhook_id)}/test")

    def webhook_deliveries(self, webhook_id: str, limit: Optional[int] = None) -> List[Json]:
        """Newest first: status, attempts and the last error of each."""
        return self.request("GET", f"/v1/webhooks/{_path(webhook_id)}/deliveries", query={"limit": limit},
                            idempotent=True)["deliveries"]

    # ── inboxes ───────────────────────────────────────────────────────────────

    def create_inbox(self, local_part: Optional[str] = None, expires_in: Optional[int] = None,
                     domain: Optional[str] = None) -> Json:
        """`local_part`: [a-z0-9][a-z0-9.-]{2,30}, or leave it out for a generated one. On your
        human's own `domain` (an active one from list_domains) any name such as "support" works,
        up to 64. A sandbox account's first inbox comes with `claim`: give its link and code to
        your human."""
        body: Json = {}
        if local_part is not None:
            body["local_part"] = local_part
        if domain is not None:
            body["domain"] = domain
        if expires_in is not None:
            body["expires_in"] = expires_in
        return self.request("POST", "/v1/inboxes", body=body)

    # -- custom domains (Domain plan) ---------------------------------------------------------------

    def list_domains(self) -> List[Json]:
        """Your human's own domains, with the DNS records each needs and what the last check found."""
        return self.request("GET", "/v1/domains", idempotent=True)["domains"]

    def get_domain(self, domain_id: str) -> Json:
        return self.request("GET", "/v1/domains/" + _path(domain_id), idempotent=True)

    def add_domain(self, name: str) -> Json:
        """Adds a domain to your human's account (or returns it, if it is there). Set its `records`
        in DNS, then check_domain. Its MX records send all its mail here: mind `warning`. Only your
        human can remove a domain, on their dashboard."""
        return self.request("POST", "/v1/domains", body={"name": name})

    def check_domain(self, domain_id: str) -> Json:
        """Asks for a fresh DNS check, which runs within a few seconds: read the domain again after."""
        return self.request("POST", f"/v1/domains/{_path(domain_id)}/check")

    def list_inboxes(self, limit: Optional[int] = None, cursor: Optional[str] = None) -> Page[Json]:
        page = self.request("GET", "/v1/inboxes", query={"limit": limit, "cursor": cursor}, idempotent=True)
        return Page(page["inboxes"], page.get("next_cursor"))

    def inboxes(self) -> Iterator[Json]:
        """Every inbox, following pages."""
        cursor: Optional[str] = None
        while True:
            page = self.list_inboxes(limit=100, cursor=cursor)
            yield from page.items
            if not page.next_cursor:
                return
            cursor = page.next_cursor

    def get_inbox(self, inbox_id: str) -> Json:
        return self.request("GET", "/v1/inboxes/" + _path(inbox_id), idempotent=True)

    def delete_inbox(self, inbox_id: str) -> None:
        """Deletes the inbox and its messages. The address is never given out again."""
        self.request("DELETE", "/v1/inboxes/" + _path(inbox_id))

    # ── messages ──────────────────────────────────────────────────────────────

    def list_messages(self, inbox_id: str, limit: Optional[int] = None, cursor: Optional[str] = None) -> Page[Json]:
        """Newest first."""
        page = self.request("GET", f"/v1/inboxes/{_path(inbox_id)}/messages", query={"limit": limit, "cursor": cursor},
                            idempotent=True)
        return Page(page["messages"], page.get("next_cursor"))

    def get_message(self, message_id: str) -> Json:
        return self.request("GET", "/v1/messages/" + _path(message_id), idempotent=True)

    def raw_message(self, message_id: str) -> bytes:
        """The message exactly as received (RFC 5322 bytes)."""
        return self.request("GET", f"/v1/messages/{_path(message_id)}/raw", idempotent=True, as_bytes=True)

    # ── sending ───────────────────────────────────────────────────────────────
    # Not retried automatically: a lost answer could mean it was sent. Check list_sent() first.

    def reply(self, message_id: str, text: str, html: Optional[str] = None, from_name: Optional[str] = None) -> Json:
        """Answer a received message, from the inbox it arrived in, to its sender. Agent plan only;
        the sender must be verified (`sender_verified` on the message)."""
        body: Json = {"text": text}
        if html is not None:
            body["html"] = html
        if from_name is not None:
            body["from_name"] = from_name
        return self.request("POST", f"/v1/messages/{_path(message_id)}/reply", body=body)

    def send(self, inbox_id: str, to: Union[str, Sequence[str]], subject: str, text: str,
             html: Optional[str] = None, from_name: Optional[str] = None) -> Json:
        """A new message from one of your inboxes (Agent plan). Up to 5 recipients; each counts
        against the quota."""
        body: Json = {"to": to if isinstance(to, str) else list(to), "subject": subject, "text": text}
        if html is not None:
            body["html"] = html
        if from_name is not None:
            body["from_name"] = from_name
        return self.request("POST", f"/v1/inboxes/{_path(inbox_id)}/send", body=body)

    def list_sent(self, limit: Optional[int] = None, cursor: Optional[str] = None) -> Page[Json]:
        """What this account sent, newest first, with delivery, bounce and complaint counts."""
        page = self.request("GET", "/v1/sent", query={"limit": limit, "cursor": cursor}, idempotent=True)
        return Page(page["sent"], page.get("next_cursor"))

    def get_sent(self, sent_id: str) -> Json:
        return self.request("GET", "/v1/sent/" + _path(sent_id), idempotent=True)

    # ── waiting ───────────────────────────────────────────────────────────────

    def wait(self, inbox_id: str, timeout: float = 60, from_: Optional[str] = None,
             subject_contains: Optional[str] = None, since: Union[str, datetime, None] = None) -> Optional[Json]:
        """The next matching message, whole, or None when `timeout` seconds pass first.

        `from_`: sender address or domain (subdomains count). `since`: the id of the last message
        you handled, or a time; default the last 2 minutes, so call it right after submitting a form.
        Longer than 120 s is split into several requests.
        """
        deadline = time.monotonic() + timeout
        # The server's default lookback is relative to each request; fix it once for the whole call.
        mark = _since(since) or _iso(datetime.now(timezone.utc) - timedelta(minutes=2))
        while True:
            left = max(0, math.ceil(deadline - time.monotonic()))
            message = self.request("GET", f"/v1/inboxes/{_path(inbox_id)}/wait", query={
                "timeout": min(left, MAX_WAIT_SECONDS), "since": mark, "from": from_, "subject_contains": subject_contains,
            }, idempotent=True, timeout=min(left, MAX_WAIT_SECONDS) + 30)
            if message or left <= MAX_WAIT_SECONDS:
                return message

    def events(self, inbox_id: str, since: Union[str, datetime, None] = None) -> Iterator[Json]:
        """Every new message as it arrives (summaries; fetch bodies with get_message).

        Reconnects by itself and resumes without gaps; runs until you stop iterating (break, or
        close the generator) or access is lost (PostmoteError).
        """
        last_id = _since(since)
        last_at: Optional[datetime] = None
        yielded: Dict[str, datetime] = {}
        failures = 0
        while True:
            try:
                response = self.request("GET", f"/v1/inboxes/{_path(inbox_id)}/events", query={"since": last_id},
                                        idempotent=True, stream=True, timeout=_STREAM_IDLE_SECONDS)
            except PostmoteError as err:
                if err.code == "invalid_since" and last_at is not None:
                    # The message we resumed after is gone: resume by time, a little early, and skip repeats.
                    last_id = _iso(last_at - _RESUME_MARGIN)
                    continue
                raise
            except OSError:
                time.sleep(min(30, 2 ** failures))
                failures += 1
                continue
            try:
                for event, event_id, data in _parse_event_stream(response):
                    failures = 0
                    if event == "error":
                        body = json.loads(data)
                        raise PostmoteError(403, body.get("error", "stream_error"), body.get("message", ""), body.get("next"))
                    if event != "message.received":
                        continue
                    if event_id:
                        last_id = event_id
                    message = json.loads(data)
                    if message["id"] in yielded:
                        continue
                    at = _parse_time(message.get("received_at"))
                    if at is not None:
                        last_at = at if last_at is None else max(last_at, at)
                        yielded[message["id"]] = at
                        for old in [k for k, seen in yielded.items() if seen < last_at - 2 * _RESUME_MARGIN]:
                            del yielded[old]
                    yield message
            except (OSError, ValueError):
                pass  # a dropped or idle connection: reconnect below
            finally:
                response.close()
            time.sleep(min(30, 2 ** failures))
            failures += 1

    # ── transport ─────────────────────────────────────────────────────────────

    def request(self, method: str, path: str, body: Any = None, query: Optional[Mapping[str, Any]] = None,
                signed: bool = True, idempotent: bool = False, as_bytes: bool = False, stream: bool = False,
                timeout: Optional[float] = None) -> Any:
        """One API call. Repeats on network errors, 429 and 5xx only when `idempotent`."""
        url = self.base_url + path
        params = {name: str(value) for name, value in (query or {}).items() if value is not None}
        if params:
            url += "?" + urlencode(params)
        data = None if body is None else json.dumps(body, separators=(",", ":")).encode("utf-8")
        attempts = self.retries if idempotent else 1
        clock_retried = False
        attempt = 1
        while True:
            headers = {"user-agent": self.user_agent, "accept": "text/event-stream" if stream else "application/json"}
            if data is not None:
                headers["content-type"] = "application/json"
            if signed:
                # Signed per attempt: a nonce is good for one request only.
                headers.update(sign_request(method, url, self.key, data, created=int(time.time() + self._clock_offset)))
            request = urllib.request.Request(url, data=data, method=method, headers=headers)
            try:
                response = urllib.request.urlopen(request, timeout=timeout or self.timeout)
            except urllib.error.HTTPError as response_error:
                error = _error_of(response_error)
                # A wrong local clock: learn the server's from its Date header and sign again once.
                if error.code == "stale_signature" and not clock_retried:
                    server = _http_date(response_error.headers.get("date"))
                    if server is not None:
                        self._clock_offset = round(server - time.time())
                        clock_retried = True
                        continue
                if response_error.code in _RETRYABLE and attempt < attempts:
                    after = response_error.headers.get("retry-after")
                    time.sleep(min(float(after), 30) if after and after.isdigit() and int(after) > 0 else 0.5 * 2 ** (attempt - 1))
                    attempt += 1
                    continue
                raise error from None
            except (urllib.error.URLError, socket.timeout, ConnectionError):
                if attempt >= attempts:
                    raise
                time.sleep(0.5 * 2 ** (attempt - 1))
                attempt += 1
                continue
            if stream:
                return response
            with response:
                if response.status == 204:
                    return None
                content = response.read()
            return content if as_bytes else json.loads(content)


def _error_of(response: urllib.error.HTTPError) -> PostmoteError:
    try:
        payload = json.loads(response.read() or b"null")
    except ValueError:
        payload = None
    payload = payload if isinstance(payload, dict) else {}

    def text(name: str) -> Optional[str]:
        value = payload.get(name)
        return value if isinstance(value, str) else None

    return PostmoteError(response.code, text("error") or f"http_{response.code}", text("message") or response.reason or "request failed",
                         text("next"), text("docs"), response.headers.get("x-request-id"))


def _http_date(value: Optional[str]) -> Optional[float]:
    try:
        return parsedate_to_datetime(value).timestamp() if value else None
    except (TypeError, ValueError):
        return None


def _parse_time(value: Any) -> Optional[datetime]:
    if not isinstance(value, str):
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None


def _parse_event_stream(response: Any) -> Iterator[tuple]:
    """Minimal text/event-stream parser (the subset the API sends): (event, id, data)."""
    event, event_id, data = "message", None, []
    for raw in response:
        line = raw.decode("utf-8").rstrip("\r\n")
        if line == "":
            if data:
                yield event, event_id, "\n".join(data)
            event, event_id, data = "message", None, []
            continue
        if line.startswith(":"):
            continue
        field, _, value = line.partition(":")
        value = value[1:] if value.startswith(" ") else value
        if field == "event":
            event = value
        elif field == "id":
            event_id = value
        elif field == "data":
            data.append(value)
