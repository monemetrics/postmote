// The postmote client. Every call is signed with the agent key; there are no tokens.

import { PostmoteError } from './errors.ts';
import { generateKey, type AgentKey } from './keys.ts';
import { solveChallenge, type Challenge } from './pow.ts';
import { signRequest } from './signing.ts';
import { VERSION } from './version.ts';
import type { Account, Claim, CreatedAccount, CreatedWebhook, Domain, Inbox, Key, LinkRequest, LinkRequestStatus, Message, MessageSummary, Page, SendResult, SentMessage, SentMessageDetail, Webhook, WebhookDelivery, WebhookEventType } from './types.ts';

export const DEFAULT_BASE_URL = 'https://postmote.com';
/** The server holds one wait for at most this long. */
export const MAX_WAIT_SECONDS = 120;
/** How far before the last message's time a stream resumes when that message is gone. */
const RESUME_MARGIN_MS = 60_000;

export interface PostmoteOptions {
  /** API origin, e.g. https://postmote.com. Must be the origin the server signs for. */
  baseUrl?: string;
  /** Default: a fresh key, which `signup()` turns into an account. Keep it: it is the account. */
  key?: AgentKey;
  fetch?: typeof fetch;
  /** Attempts for requests that are safe to repeat (default 3). */
  retries?: number;
  userAgent?: string;
}

export interface WaitOptions {
  /** Seconds the whole call may take. Longer than 120 s is split into several requests. Default 60. */
  timeout?: number;
  /** Sender address or domain (subdomains included) */
  from?: string;
  subjectContains?: string;
  /** Message id to continue after, or a time. Default: the last 2 minutes. */
  since?: string | Date;
  signal?: AbortSignal;
}

interface RequestOptions {
  body?: unknown;
  query?: Record<string, string | number | undefined>;
  signed?: boolean;
  signal?: AbortSignal;
  /** Repeat on network errors, 429 and 5xx. Only for calls that are safe to repeat. */
  idempotent?: boolean;
  /** Response handling; default JSON, null for 204. */
  as?: 'json' | 'bytes' | 'response';
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener('abort', abort);
      resolve();
    }
    function abort() {
      clearTimeout(timer);
      reject(signal!.reason);
    }
    signal?.addEventListener('abort', abort, { once: true });
  });

async function errorOf(response: Response): Promise<PostmoteError> {
  const requestId = response.headers.get('x-request-id');
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  const text = (key: string) => (typeof body?.[key] === 'string' ? (body[key] as string) : null);
  return new PostmoteError(
    response.status,
    text('error') ?? `http_${response.status}`,
    text('message') ?? (response.statusText || 'request failed'),
    text('next'),
    text('docs'),
    requestId,
  );
}

const retryable = (status: number) => status === 429 || status === 502 || status === 503 || status === 504;

export class Postmote {
  readonly baseUrl: string;
  readonly key: AgentKey;
  private readonly fetch: typeof fetch;
  private readonly retries: number;
  private readonly userAgent: string;
  /** Server clock minus ours, in seconds, learned from a stale_signature answer. */
  private clockOffset = 0;

  constructor(options: PostmoteOptions = {}) {
    const url = new URL(options.baseUrl ?? DEFAULT_BASE_URL);
    if (url.pathname !== '/' || url.search) throw new Error('baseUrl must be an origin, without a path');
    this.baseUrl = url.origin;
    this.key = options.key ?? generateKey();
    this.fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.retries = Math.max(1, options.retries ?? 3);
    this.userAgent = options.userAgent ?? `postmote-sdk/${VERSION}`;
  }

  // ── accounts ──────────────────────────────────────────────────────────────

  /**
   * Turn this key into a sandbox account: fetch a proof-of-work challenge, solve it (about a
   * second), create the account. Calling it again for a key that has an account is harmless.
   */
  async signup(options: { signal?: AbortSignal } = {}): Promise<CreatedAccount | Account> {
    for (let attempt = 1; ; attempt++) {
      const challenge = await this.request<Challenge>('POST', '/v1/challenges', {
        body: { pubkey: this.key.pubkey, scope: 'create_account' }, signed: false, idempotent: true, signal: options.signal,
      });
      const counter = await solveChallenge(challenge, { signal: options.signal });
      try {
        return await this.request<CreatedAccount>('POST', '/v1/accounts', { body: { challenge, counter }, signal: options.signal });
      } catch (err) {
        if (!(err instanceof PostmoteError)) throw err;
        // An earlier attempt may have got through before its answer was lost.
        if (err.code === 'key_exists' || err.code === 'challenge_used') return this.account(options);
        const again = ['difficulty_increased', 'challenge_expired', 'invalid_challenge'].includes(err.code);
        if (!again || attempt >= 3) throw err;
      }
    }
  }

  account(options: { signal?: AbortSignal } = {}): Promise<Account> {
    return this.request('GET', '/v1/account', { idempotent: true, signal: options.signal });
  }

  // ── humans ────────────────────────────────────────────────────────────────

  /**
   * A link for a human to claim this sandbox account: they sign in, approve, and the account's
   * limits become their plan's. Show them `claim_url` and `code`; `account()` shows "claimed" after.
   */
  createClaim(options: { signal?: AbortSignal } = {}): Promise<Claim> {
    return this.request('POST', '/v1/claims', { signal: options.signal });
  }

  /**
   * Ask a human to let this key into their account, as a new agent or into an existing one
   * (recovery). The key must not have an account. Poll `linkRequestStatus()` for the decision.
   */
  createLinkRequest(options: { label?: string; signal?: AbortSignal } = {}): Promise<LinkRequest> {
    return this.request('POST', '/v1/link-requests', { body: options.label ? { label: options.label } : {}, signal: options.signal });
  }

  linkRequestStatus(options: { signal?: AbortSignal } = {}): Promise<LinkRequestStatus> {
    return this.request('GET', '/v1/link-requests/latest', { idempotent: true, signal: options.signal });
  }

  async listKeys(options: { signal?: AbortSignal } = {}): Promise<Key[]> {
    return (await this.request<{ keys: Key[] }>('GET', '/v1/keys', { idempotent: true, signal: options.signal })).keys;
  }

  /** Needs the account:admin scope. */
  addKey(options: { pubkey: string; scopes?: string[]; label?: string; signal?: AbortSignal }): Promise<Key> {
    const { signal, ...body } = options;
    return this.request('POST', '/v1/keys', { body, signal });
  }

  /** Needs the account:admin scope. Takes effect on the key's next request. */
  async revokeKey(id: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    await this.request('DELETE', `/v1/keys/${encodeURIComponent(id)}`, { signal: options.signal });
  }

  // ── webhooks ──────────────────────────────────────────────────────────────

  /**
   * Have events POSTed to `url` (public https). Keep the returned `secret`: it is shown only
   * now, and `verifyWebhook` needs it. Default: every event.
   */
  createWebhook(options: { url: string; events?: WebhookEventType[]; signal?: AbortSignal }): Promise<CreatedWebhook> {
    const { signal, ...body } = options;
    return this.request('POST', '/v1/webhooks', { body, signal });
  }

  async listWebhooks(options: { signal?: AbortSignal } = {}): Promise<Webhook[]> {
    const { webhooks } = await this.request<{ webhooks: Webhook[] }>('GET', '/v1/webhooks', { idempotent: true, signal: options.signal });
    return webhooks;
  }

  async deleteWebhook(id: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    await this.request('DELETE', `/v1/webhooks/${encodeURIComponent(id)}`, { signal: options.signal });
  }

  /** Sends a `webhook.test` event now, and turns a disabled webhook back on. */
  testWebhook(id: string, options: { signal?: AbortSignal } = {}): Promise<{ delivery_id: string }> {
    return this.request('POST', `/v1/webhooks/${encodeURIComponent(id)}/test`, { signal: options.signal });
  }

  /** Newest first: status, attempts and the last error of each. */
  async webhookDeliveries(id: string, options: { limit?: number; signal?: AbortSignal } = {}): Promise<WebhookDelivery[]> {
    const { deliveries } = await this.request<{ deliveries: WebhookDelivery[] }>(
      'GET', `/v1/webhooks/${encodeURIComponent(id)}/deliveries`, { query: { limit: options.limit }, idempotent: true, signal: options.signal },
    );
    return deliveries;
  }

  // ── inboxes ───────────────────────────────────────────────────────────────

  /**
   * `localPart`: [a-z0-9][a-z0-9.-]{2,30}, or leave it out for a generated one. On your human's
   * own `domain` (an active one from listDomains) any name such as "support" works, up to 64.
   */
  createInbox(options: { localPart?: string; domain?: string; expiresIn?: number; signal?: AbortSignal } = {}): Promise<Inbox> {
    const body: Record<string, unknown> = {};
    if (options.localPart !== undefined) body.local_part = options.localPart;
    if (options.domain !== undefined) body.domain = options.domain;
    if (options.expiresIn !== undefined) body.expires_in = options.expiresIn;
    return this.request('POST', '/v1/inboxes', { body, signal: options.signal });
  }

  async listInboxes(options: { limit?: number; cursor?: string; signal?: AbortSignal } = {}): Promise<Page<Inbox>> {
    const page = await this.request<{ inboxes: Inbox[]; next_cursor: string | null }>('GET', '/v1/inboxes', {
      query: { limit: options.limit, cursor: options.cursor }, idempotent: true, signal: options.signal,
    });
    return { items: page.inboxes, next_cursor: page.next_cursor };
  }

  async *inboxes(options: { signal?: AbortSignal } = {}): AsyncGenerator<Inbox> {
    for (let cursor: string | undefined; ; ) {
      const page = await this.listInboxes({ limit: 100, cursor, signal: options.signal });
      yield* page.items;
      if (!page.next_cursor) return;
      cursor = page.next_cursor;
    }
  }

  getInbox(id: string, options: { signal?: AbortSignal } = {}): Promise<Inbox> {
    return this.request('GET', `/v1/inboxes/${encodeURIComponent(id)}`, { idempotent: true, signal: options.signal });
  }

  /** Deletes the inbox and its messages. The address is never given out again. */
  async deleteInbox(id: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    await this.request('DELETE', `/v1/inboxes/${encodeURIComponent(id)}`, { signal: options.signal });
  }

  // ── custom domains (Domain plan) ──────────────────────────────────────────

  /** Your human's own domains, with the DNS records each needs and what the last check found. */
  async listDomains(options: { signal?: AbortSignal } = {}): Promise<Domain[]> {
    return (await this.request<{ domains: Domain[] }>('GET', '/v1/domains', { idempotent: true, signal: options.signal })).domains;
  }

  getDomain(id: string, options: { signal?: AbortSignal } = {}): Promise<Domain> {
    return this.request('GET', `/v1/domains/${encodeURIComponent(id)}`, { idempotent: true, signal: options.signal });
  }

  /**
   * Adds a domain to your human's account (or returns it, if it is there). Set its `records` in
   * DNS, then checkDomain. Its MX records send all its mail here: mind `warning`. Only your
   * human can remove a domain, on their dashboard.
   */
  addDomain(name: string, options: { signal?: AbortSignal } = {}): Promise<Domain> {
    return this.request('POST', '/v1/domains', { body: { name }, signal: options.signal });
  }

  /** Asks for a fresh DNS check, which runs within a few seconds: read the domain again after. */
  checkDomain(id: string, options: { signal?: AbortSignal } = {}): Promise<Domain> {
    return this.request('POST', `/v1/domains/${encodeURIComponent(id)}/check`, { signal: options.signal });
  }

  // ── messages ──────────────────────────────────────────────────────────────

  /** Newest first. */
  async listMessages(
    inboxId: string,
    options: { limit?: number; cursor?: string; signal?: AbortSignal } = {},
  ): Promise<Page<MessageSummary>> {
    const page = await this.request<{ messages: MessageSummary[]; next_cursor: string | null }>(
      'GET', `/v1/inboxes/${encodeURIComponent(inboxId)}/messages`,
      { query: { limit: options.limit, cursor: options.cursor }, idempotent: true, signal: options.signal },
    );
    return { items: page.messages, next_cursor: page.next_cursor };
  }

  getMessage(id: string, options: { signal?: AbortSignal } = {}): Promise<Message> {
    return this.request('GET', `/v1/messages/${encodeURIComponent(id)}`, { idempotent: true, signal: options.signal });
  }

  /** The message exactly as received (RFC 5322 bytes). */
  rawMessage(id: string, options: { signal?: AbortSignal } = {}): Promise<Uint8Array> {
    return this.request('GET', `/v1/messages/${encodeURIComponent(id)}/raw`, { idempotent: true, as: 'bytes', signal: options.signal });
  }

  // ── sending ───────────────────────────────────────────────────────────────
  // Not retried automatically: a lost answer could mean it was sent. Check sent() first.

  /**
   * Answer a received message, from the inbox it arrived in, to its sender. Agent plan
   * only; the sender must be verified (`sender_verified` on the message).
   */
  reply(messageId: string, options: { text: string; html?: string; fromName?: string; signal?: AbortSignal }): Promise<SendResult> {
    const { signal, fromName, ...body } = options;
    return this.request('POST', `/v1/messages/${encodeURIComponent(messageId)}/reply`, {
      body: { ...body, ...(fromName !== undefined ? { from_name: fromName } : {}) }, signal,
    });
  }

  /** A new message from one of your inboxes (Agent plan). Up to 5 recipients; each counts against the quota. */
  send(inboxId: string, options: { to: string | string[]; subject: string; text: string; html?: string; fromName?: string; signal?: AbortSignal }): Promise<SendResult> {
    const { signal, fromName, ...body } = options;
    return this.request('POST', `/v1/inboxes/${encodeURIComponent(inboxId)}/send`, {
      body: { ...body, ...(fromName !== undefined ? { from_name: fromName } : {}) }, signal,
    });
  }

  /** What this account sent, newest first, with delivery, bounce and complaint counts. */
  async listSent(options: { limit?: number; cursor?: string; signal?: AbortSignal } = {}): Promise<Page<SentMessage>> {
    const page = await this.request<{ sent: SentMessage[]; next_cursor: string | null }>(
      'GET', '/v1/sent', { query: { limit: options.limit, cursor: options.cursor }, idempotent: true, signal: options.signal },
    );
    return { items: page.sent, next_cursor: page.next_cursor };
  }

  getSent(id: string, options: { signal?: AbortSignal } = {}): Promise<SentMessageDetail> {
    return this.request('GET', `/v1/sent/${encodeURIComponent(id)}`, { idempotent: true, signal: options.signal });
  }

  // ── waiting ───────────────────────────────────────────────────────────────

  /**
   * The next matching message, whole, or null when `timeout` passes first. Pass the id of the
   * last message you handled as `since`, or the same message may come back.
   */
  async wait(inboxId: string, options: WaitOptions = {}): Promise<Message | null> {
    const total = options.timeout ?? 60;
    const deadline = Date.now() + total * 1000;
    let since = options.since instanceof Date ? options.since.toISOString() : options.since;
    // The server's default lookback is relative to each request; fix it once for the whole call.
    since ??= new Date(Date.now() - 2 * 60 * 1000).toISOString();
    for (;;) {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      const message = await this.request<Message | null>('GET', `/v1/inboxes/${encodeURIComponent(inboxId)}/wait`, {
        query: { timeout: Math.min(left, MAX_WAIT_SECONDS), since, from: options.from, subject_contains: options.subjectContains },
        idempotent: true,
        signal: options.signal,
      });
      if (message || left <= MAX_WAIT_SECONDS) return message;
    }
  }

  /**
   * Every new message as it arrives (summaries; fetch bodies with getMessage). Reconnects by
   * itself and resumes without gaps. Ends only when `signal` aborts or access is lost.
   */
  async *events(inboxId: string, options: { since?: string | Date; signal?: AbortSignal } = {}): AsyncGenerator<MessageSummary> {
    let lastId = options.since instanceof Date ? options.since.toISOString() : options.since;
    // To resume after the last message we yielded even once it is gone (expired or deleted):
    // its time, and what we yielded around it, since a time-based resume starts a little early.
    let lastAt: number | undefined;
    const yielded = new Map<string, number>();
    for (let failures = 0; ; ) {
      options.signal?.throwIfAborted();
      let response: Response;
      try {
        response = await this.request<Response>('GET', `/v1/inboxes/${encodeURIComponent(inboxId)}/events`, {
          query: { since: lastId }, as: 'response', idempotent: true, signal: options.signal,
        });
      } catch (err) {
        if (err instanceof PostmoteError && err.code === 'invalid_since' && lastAt !== undefined) {
          // Message times can be a little out of order: start early, and skip repeats below.
          lastId = new Date(lastAt - RESUME_MARGIN_MS).toISOString();
          continue;
        }
        if (err instanceof PostmoteError || options.signal?.aborted) throw err;
        await sleep(Math.min(30_000, 1000 * 2 ** failures++), options.signal);
        continue;
      }
      try {
        for await (const event of parseEventStream(response.body!)) {
          failures = 0;
          if (event.event === 'error') {
            const body = JSON.parse(event.data) as { error: string; message: string; next?: string };
            throw new PostmoteError(403, body.error, body.message, body.next ?? null, null, null);
          }
          if (event.event !== 'message.received') continue;
          if (event.id) lastId = event.id;
          const message = JSON.parse(event.data) as MessageSummary;
          if (yielded.has(message.id)) continue;
          const at = Date.parse(message.received_at);
          if (Number.isFinite(at)) {
            lastAt = Math.max(lastAt ?? at, at);
            yielded.set(message.id, at);
            for (const [id, seen] of yielded) if (seen < lastAt - 2 * RESUME_MARGIN_MS) yielded.delete(id);
          }
          yield message;
        }
      } catch (err) {
        if (err instanceof PostmoteError || options.signal?.aborted) throw err;
      }
      await sleep(Math.min(30_000, 1000 * 2 ** failures++), options.signal);
    }
  }

  // ── transport ─────────────────────────────────────────────────────────────

  async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const url = new URL(path, this.baseUrl);
    for (const [name, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    const body = options.body === undefined ? null : Buffer.from(JSON.stringify(options.body));
    const attempts = options.idempotent ? this.retries : 1;
    let clockRetried = false;

    for (let attempt = 1; ; attempt++) {
      let response: Response;
      try {
        response = await this.fetch(url.href, {
          method,
          body,
          signal: options.signal,
          headers: {
            'user-agent': this.userAgent,
            accept: options.as === 'response' ? 'text/event-stream' : 'application/json',
            ...(body ? { 'content-type': 'application/json' } : {}),
            // Signed per attempt: a nonce is good for one request only.
            ...(options.signed === false
              ? {}
              : signRequest({ method, url: url.href, body, key: this.key, created: Math.floor(Date.now() / 1000 + this.clockOffset) })),
          },
        });
      } catch (err) {
        if (options.signal?.aborted || attempt >= attempts) throw err;
        await sleep(500 * 2 ** (attempt - 1), options.signal);
        continue;
      }

      if (response.ok) {
        if (options.as === 'response') return response as T;
        if (response.status === 204) return null as T;
        if (options.as === 'bytes') return new Uint8Array(await response.arrayBuffer()) as T;
        return (await response.json()) as T;
      }
      const error = await errorOf(response);
      // A wrong local clock: learn the server's from its Date header and sign again once.
      if (error.code === 'stale_signature' && !clockRetried) {
        const serverTime = Date.parse(response.headers.get('date') ?? '');
        if (Number.isFinite(serverTime)) {
          this.clockOffset = Math.round((serverTime - Date.now()) / 1000);
          clockRetried = true;
          attempt--;
          continue;
        }
      }
      if (retryable(response.status) && attempt < attempts) {
        const after = Number(response.headers.get('retry-after'));
        await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 30) * 1000 : 500 * 2 ** (attempt - 1), options.signal);
        continue;
      }
      throw error;
    }
  }
}

interface StreamEvent {
  event: string;
  id: string | null;
  data: string;
}

/** Minimal text/event-stream parser (the subset the API sends). */
export async function* parseEventStream(body: ReadableStream<Uint8Array>): AsyncGenerator<StreamEvent> {
  const decoder = new TextDecoder();
  let buffer = '';
  const reader = body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, '\n');
      for (let end = buffer.indexOf('\n\n'); end !== -1; end = buffer.indexOf('\n\n')) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const event: StreamEvent = { event: 'message', id: null, data: '' };
        const data: string[] = [];
        for (const line of block.split('\n')) {
          if (line === '' || line.startsWith(':')) continue;
          const colon = line.indexOf(':');
          const field = colon === -1 ? line : line.slice(0, colon);
          const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
          if (field === 'event') event.event = value;
          else if (field === 'id') event.id = value;
          else if (field === 'data') data.push(value);
        }
        if (data.length === 0) continue;
        event.data = data.join('\n');
        yield event;
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}
