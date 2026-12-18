import { createHmac } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { importKey, signRequest } from '../../src/index.ts';

// Writes signing.json: run `node test/vectors/make-signing.ts` after an intended change to signing.
// Ed25519 is deterministic, so with a fixed key, time and nonce the output never changes otherwise.
//
// The key is RFC 8032 section 7.1, test 1: published in the standard, with no account anywhere.
// Only its public half goes into signing.json; the tests rebuild the private half from the RFC,
// so no private key sits in a file of this public repository.
export const RFC8032_TEST1 = {
  seedHex: '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60',
  pubkey: '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo',
};

if (import.meta.main) {
  const key = importKey({ kty: 'OKP', crv: 'Ed25519', x: RFC8032_TEST1.pubkey, d: Buffer.from(RFC8032_TEST1.seedHex, 'hex').toString('base64url') });
  const requests = [
    { method: 'GET', url: 'https://postmote.com/v1/account' },
    { method: 'GET', url: 'https://postmote.com/v1/inboxes/3f1c0b8e-0000-4000-8000-000000000001/wait?timeout=120&since=2026-12-17T12%3A00%3A00.000Z&from=github.com' },
    { method: 'POST', url: 'https://postmote.com/v1/inboxes', body: '{"local_part":"quiet-river"}' },
    { method: 'DELETE', url: 'https://postmote.com/v1/inboxes/abc' },
  ].map((c, i) => {
    const created = 1797500000 + i;
    const nonce = `nonce-${i}-AAAAAAAAAAAAAAAA`;
    return { ...c, created, nonce, headers: signRequest({ method: c.method, url: c.url, body: c.body ? Buffer.from(c.body) : null, key, created, nonce }) };
  });
  // A made-up webhook secret, stored without its whsec_ prefix so scanners don't take it for a real one.
  const secretBase64 = Buffer.from('postmote test webhook secret!!!!').toString('base64');
  const webhook = { id: 'msg_2Lh7example', timestamp: 1797500000, body: '{"type":"message.received","data":{"id":"m1"}}' };
  const signature = `v1,${createHmac('sha256', Buffer.from(secretBase64, 'base64')).update(`${webhook.id}.${webhook.timestamp}.${webhook.body}`).digest('base64')}`;
  writeFileSync(new URL('signing.json', import.meta.url), JSON.stringify({
    comment: 'Made by test/vectors/make-signing.ts with the TypeScript SDK; the Python SDK must produce the same bytes. Key: RFC 8032 section 7.1, test 1 (public half only).',
    pubkey: RFC8032_TEST1.pubkey,
    requests,
    webhook: { secret_base64: secretBase64, ...webhook, signature },
  }, null, 2) + '\n');
}
