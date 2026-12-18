// The SDK's signing, proof-of-work and webhook checks, against independent verifiers written
// here from the specs (RFC 9421, Standard Webhooks) and the published vectors.

import assert from 'node:assert/strict';
import { createHash, createHmac, createPrivateKey, createPublicKey, randomBytes, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { exportKey, generateKey, importKey, parseEventStream, Postmote, signRequest, solveChallenge, verifyWebhook, WebhookVerificationError } from '../src/index.ts';
import { RFC8032_TEST1 } from './vectors/make-signing.ts';

const now = Date.UTC(2026, 10, 30, 12);

/** RFC 9421 verification of the profile the API accepts. Returns the signer's public key. */
function verifySigned(method: string, url: string, headers: Record<string, string>, body: Uint8Array | null): string {
  const input = headers['signature-input']!.replace(/^sig1=/, '');
  const keyid = /;keyid="ed25519:([A-Za-z0-9_-]{43})"/.exec(input)![1]!;
  const names = [.../^\(([^)]*)\)/.exec(input)![1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
  const value = (name: string) => {
    if (name === '@method') return method;
    if (name === '@target-uri') return url;
    if (name === 'content-digest') {
      assert.equal(headers['content-digest'], `sha-256=:${createHash('sha256').update(body!).digest('base64')}:`);
      return headers['content-digest']!;
    }
    throw new Error(`unexpected component ${name}`);
  };
  const base = [...names.map((name) => `"${name}": ${value(name)}`), `"@signature-params": ${input}`].join('\n');
  const signature = Buffer.from(/^sig1=:(.*):$/.exec(headers.signature!)![1]!, 'base64');
  const publicKey = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: keyid } });
  assert.ok(verify(null, Buffer.from(base), publicKey, signature), 'signature does not verify');
  return keyid;
}

test('signatures verify per RFC 9421, and cover method, URL and body', () => {
  const key = generateKey();
  for (const body of [null, Buffer.from('{"local_part":"a\\"b"}')]) {
    const url = 'https://postmote.com/v1/inboxes?limit=5&cursor=a%20b';
    const headers = signRequest({ method: 'post', url, body, key, created: now / 1000 });
    assert.equal(verifySigned('POST', url, headers, body), key.pubkey);
    assert.equal('content-digest' in headers, body !== null);
    assert.throws(() => verifySigned('GET', url, headers, body), /does not verify/);
    assert.throws(() => verifySigned('POST', `${url}x`, headers, body), /does not verify/);
  }
});

test('the worked example in the signing docs is what the SDK produces', () => {
  const hex = (h: string) => Buffer.from(h, 'hex').toString('base64url');
  const key = importKey({
    kty: 'OKP', crv: 'Ed25519',
    d: hex('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60'),
    x: hex('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a'),
  });
  const keyid = 'keyid="ed25519:11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo"';
  const post = signRequest({
    method: 'POST', url: 'https://postmote.com/v1/inboxes', body: Buffer.from('{"local_part":"my-agent"}'),
    key, created: 1795000000, nonce: 'bm9uY2UtZXhhbXBsZS0x',
  });
  assert.deepEqual(post, {
    'content-digest': 'sha-256=:YwEgpUdn/0ApJBD4U4Wl1EU7txlie6b/6EBeXo+UIsg=:',
    'signature-input': `sig1=("@method" "@target-uri" "content-digest");created=1795000000;nonce="bm9uY2UtZXhhbXBsZS0x";${keyid}`,
    signature: 'sig1=:/qzhESrkYlxGwh89lUl1HQ867i/srN4A6vhkgaSTsSTfFe8zxlklRwTMF8NB2gaRI1vU9+J8Ohz3lZBcXaEzBg==:',
  });
  const get = signRequest({
    method: 'GET', url: 'https://postmote.com/v1/inboxes/0b7c2f9e-6a51-4c1e-9d3a-2f6e8c4b1a70/wait?timeout=120',
    key, created: 1795000000, nonce: 'bm9uY2UtZXhhbXBsZS0y',
  });
  assert.deepEqual(get, {
    'signature-input': `sig1=("@method" "@target-uri");created=1795000000;nonce="bm9uY2UtZXhhbXBsZS0y";${keyid}`,
    signature: 'sig1=:0nBcp2svMuTTRHlYjF9+Wv4gNGvQL+tdCeIwhBB/QVCg6RwcVE+1MJqZyI4PwSMV/sUEzo6iBIR0pVgTUNCFDQ==:',
  });
});

test('keys survive export and import', () => {
  const key = generateKey();
  const again = importKey(JSON.stringify(exportKey(key)));
  assert.equal(again.pubkey, key.pubkey);
  const pem = key.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  assert.equal(importKey(pem).pubkey, key.pubkey);
  assert.throws(() => importKey({ ...exportKey(key), x: generateKey().pubkey }));
});

test('proof of work finds the smallest solution in the published vectors', async () => {
  const vectors = JSON.parse(readFileSync(new URL('vectors/pow.json', import.meta.url), 'utf8')) as
    { seed: string; pubkey: string; difficulty: number; counter: string }[];
  const checked = vectors.filter((v) => v.difficulty <= 16 && BigInt(v.counter) < 2n ** 53n);
  assert.ok(checked.length > 0);
  for (const v of checked) assert.equal(await solveChallenge(v, { chunk: 1000 }), v.counter);
  const challenge = { seed: randomBytes(16).toString('base64url'), pubkey: generateKey().pubkey, difficulty: 10 };
  const counter = BigInt(await solveChallenge(challenge));
  const input = Buffer.concat([Buffer.from(challenge.seed, 'base64url'), Buffer.from(challenge.pubkey, 'base64url'), Buffer.alloc(8)]);
  input.writeBigUInt64BE(counter, 48);
  const digest = createHash('sha256').update(input).digest();
  assert.equal(digest[0], 0);
  assert.ok(digest[1]! < 0x40, 'fewer than 10 leading zero bits');
});

test('event stream parser', async () => {
  const text = ': connected\n\nid: m1\nevent: message.received\ndata: {"a":\ndata: 1}\n\n: keep-alive\n\nevent: error\ndata: {}\n\n';
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
      controller.close();
    },
  });
  const events = [];
  for await (const event of parseEventStream(body)) events.push(event);
  assert.deepEqual(events, [
    { event: 'message.received', id: 'm1', data: '{"a":\n1}' },
    { event: 'error', id: null, data: '{}' },
  ]);
});

test('verifyWebhook accepts Standard Webhooks signatures, and nothing else', () => {
  const secret = `whsec_${randomBytes(24).toString('base64')}`;
  const sign = (id: string, ts: number, body: string) =>
    `v1,${createHmac('sha256', Buffer.from(secret.slice(6), 'base64')).update(`${id}.${ts}.${body}`).digest('base64')}`;
  const body = JSON.stringify({ type: 'webhook.test', timestamp: '2026-12-01T00:00:00.000Z', data: { webhook_id: 'w' } });
  const at = 1_767_225_600_000;
  const ts = at / 1000;
  const headers = { 'webhook-id': 'd1', 'webhook-timestamp': String(ts), 'webhook-signature': `v1,bogus ${sign('d1', ts, body)}` };
  assert.equal(verifyWebhook(secret, headers, body, { now: at }).type, 'webhook.test');
  assert.equal(verifyWebhook(secret, new Headers(headers), Buffer.from(body), { now: at }).data.webhook_id, 'w');
  assert.throws(() => verifyWebhook(secret, headers, `${body} `, { now: at }), WebhookVerificationError);
  assert.throws(() => verifyWebhook(`whsec_${randomBytes(24).toString('base64')}`, headers, body, { now: at }), WebhookVerificationError);
  assert.throws(() => verifyWebhook(secret, headers, body, { now: at + 301_000 }), /too old/);
  assert.throws(() => verifyWebhook(secret, { ...headers, 'webhook-id': 'd2' }, body, { now: at }), WebhookVerificationError);
});

test('events resumes by time when the message it resumes after is gone', async () => {
  const inbox = '0b7c2f9e-6a51-4c1e-9d3a-2f6e8c4b1a70';
  const msg = (n: number, at: string) => ({
    id: `${n}${n}${n}${n}${n}${n}${n}${n}-1111-4111-8111-111111111111`, inbox_id: inbox, from: 'a@example.com', to: 'b@example.com',
    subject: null, received_at: at, size: 1, spam_score: null, sender_verified: null,
  });
  const [a, b, c] = [msg(1, '2026-12-17T10:00:00.000Z'), msg(2, '2026-12-17T10:00:30.500Z'), msg(3, '2026-12-17T10:00:30.400Z')];
  const sse = (...messages: ReturnType<typeof msg>[]) => new Response(
    messages.map((m) => `event: message.received\nid: ${m.id}\ndata: ${JSON.stringify(m)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } });
  const asked: (string | null)[] = [];
  const fetch = async (url: string | URL | Request) => {
    const since = new URL(String(url)).searchParams.get('since');
    asked.push(since);
    if (asked.length === 1) return sse(a, b); // then the connection drops
    if (since === b.id) {
      return new Response(JSON.stringify({ error: 'invalid_since', message: 'gone', next: null, docs: null }), { status: 400, headers: { 'content-type': 'application/json' } });
    }
    return sse(a, c, b); // c was received just before b, but stored after it
  };
  const client = new Postmote({ baseUrl: 'https://postmote.test', key: generateKey(), fetch: fetch as typeof globalThis.fetch });
  const got: string[] = [];
  for await (const message of client.events(inbox)) {
    got.push(message.id);
    if (got.length === 3) break;
  }
  assert.deepEqual(got, [a.id, b.id, c.id], 'each message once, none lost');
  assert.deepEqual(asked, [null, b.id, '2026-12-17T09:59:30.500Z']);
});

test('signing matches the shared vectors the Python SDK is tested against', () => {
  const vectors = JSON.parse(readFileSync(new URL('vectors/signing.json', import.meta.url), 'utf8')) as {
    pubkey: string; requests: { method: string; url: string; body?: string; created: number; nonce: string; headers: Record<string, string> }[];
  };
  // The private half is rebuilt from RFC 8032 here, never stored in the repository.
  const seed = Buffer.from(RFC8032_TEST1.seedHex, 'hex');
  const key = importKey({ kty: 'OKP', crv: 'Ed25519', x: vectors.pubkey, d: seed.toString('base64url') });
  const pem = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' })
    .export({ format: 'pem', type: 'pkcs8' }).toString();
  assert.equal(importKey(pem).pubkey, vectors.pubkey, 'PKCS#8 PEM');
  for (const c of vectors.requests) {
    const headers = signRequest({ method: c.method, url: c.url, body: c.body ? Buffer.from(c.body) : null, key, created: c.created, nonce: c.nonce });
    assert.deepEqual(headers, c.headers, `${c.method} ${c.url}`);
  }
});
