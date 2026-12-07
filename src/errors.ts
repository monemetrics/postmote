/** An error response from the API. `next` says what to do about it. */
export class PostmoteError extends Error {
  override readonly name = 'PostmoteError';
  readonly status: number;
  /** machine-readable, e.g. `inbox_limit`; see `docs` */
  readonly code: string;
  readonly next: string | null;
  readonly docs: string | null;
  readonly requestId: string | null;

  constructor(status: number, code: string, message: string, next: string | null, docs: string | null, requestId: string | null) {
    super(message);
    this.status = status;
    this.code = code;
    this.next = next;
    this.docs = docs;
    this.requestId = requestId;
  }

  toJSON() {
    return { status: this.status, error: this.code, message: this.message, next: this.next, docs: this.docs, request_id: this.requestId };
  }
}
