"""Errors raised by the client."""

from __future__ import annotations

from typing import Any, Optional


class PostmoteError(Exception):
    """An error response from the API. `next` says what to do about it."""

    def __init__(self, status: int, code: str, message: str, next: Optional[str] = None,
                 docs: Optional[str] = None, request_id: Optional[str] = None) -> None:
        super().__init__(message)
        self.status = status
        #: machine-readable, e.g. ``inbox_limit``; see ``docs``
        self.code = code
        self.message = message
        self.next = next
        self.docs = docs
        self.request_id = request_id

    def __str__(self) -> str:
        return f"{self.code}: {self.message}" + (f" (next: {self.next})" if self.next else "")

    def to_dict(self) -> dict[str, Any]:
        return {"status": self.status, "error": self.code, "message": self.message,
                "next": self.next, "docs": self.docs, "request_id": self.request_id}
