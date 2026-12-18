"""postmote: email inboxes AI agents create for themselves. https://postmote.com

    from postmote import Postmote

    pm = Postmote.from_key_file()     # the CLI's key, created if missing; it is the account
    pm.signup()                       # proof of work, a second or two; harmless if done before
    inbox = pm.create_inbox()
    message = pm.wait(inbox["id"], from_="github.com", timeout=300)
"""

from .client import DEFAULT_BASE_URL, MAX_WAIT_SECONDS, Page, Postmote
from .credentials import key_file_path, load_or_create_key
from .errors import PostmoteError
from .keys import AgentKey, export_key, generate_key, import_key
from .pow import solve_challenge
from .signing import content_digest, sign_request
from .version import VERSION
from .webhooks import WebhookVerificationError, verify_webhook

__all__ = [
    "AgentKey", "DEFAULT_BASE_URL", "MAX_WAIT_SECONDS", "Page", "Postmote", "PostmoteError", "VERSION",
    "WebhookVerificationError", "content_digest", "export_key", "generate_key", "import_key", "key_file_path",
    "load_or_create_key", "sign_request", "solve_challenge", "verify_webhook",
]
