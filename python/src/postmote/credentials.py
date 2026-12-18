"""Where the CLI keeps the agent key, so Python and the CLI share one account.

One file per API host, readable only by the user:
    $POSTMOTE_KEY_FILE, else $POSTMOTE_HOME/<host>.json, else $XDG_CONFIG_HOME/postmote/<host>.json,
    else ~/.config/postmote/<host>.json
$POSTMOTE_KEY (JWK JSON) takes precedence over any file. The key *is* the account.
"""

from __future__ import annotations

import json
import os
import re
from datetime import datetime, timezone
from typing import Mapping, Optional, Tuple
from urllib.parse import urlsplit

from .keys import AgentKey, export_key, generate_key, import_key


def _setting(env: Mapping[str, str], name: str) -> Optional[str]:
    return env.get(f"POSTMOTE_{name}") or env.get(f"BOTMAIL_{name}") or None


def key_file_path(base_url: str, env: Optional[Mapping[str, str]] = None) -> str:
    """The key file the CLI uses for `base_url`."""
    env = os.environ if env is None else env
    explicit = _setting(env, "KEY_FILE")
    if explicit:
        return os.path.expanduser(explicit)
    home = _setting(env, "HOME")
    if home:
        directory = os.path.expanduser(home)
    else:
        base = env.get("XDG_CONFIG_HOME") or os.path.join(os.path.expanduser("~"), ".config")
        directory = os.path.join(base, "postmote")
    host = urlsplit(base_url).netloc
    return os.path.join(directory, re.sub(r"[^a-zA-Z0-9.-]", "_", host) + ".json")


def load_or_create_key(base_url: str, env: Optional[Mapping[str, str]] = None) -> Tuple[AgentKey, Optional[str]]:
    """The saved key for `base_url` (and its path; None for $POSTMOTE_KEY), creating one if none.

    A new key is saved before it is used, so no account can exist whose key was lost. If another
    process saves one at the same moment, that one wins.
    """
    env = os.environ if env is None else env
    inline = _setting(env, "KEY")
    if inline:
        return import_key(inline), None
    path = key_file_path(base_url, env)
    try:
        with open(path, encoding="utf-8") as f:
            return import_key(json.load(f)), path
    except FileNotFoundError:
        pass
    os.makedirs(os.path.dirname(path) or ".", mode=0o700, exist_ok=True)
    key = generate_key()
    record = {"api": base_url, "pubkey": key.pubkey, "key": export_key(key),
              "created_at": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")}
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        with open(path, encoding="utf-8") as f:
            return import_key(json.load(f)), path
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(record, f, indent=2)
        f.write("\n")
    return key, path
