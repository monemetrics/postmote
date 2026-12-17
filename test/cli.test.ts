import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createKey, loadKey } from '../src/cli/credentials.ts';
import { formatAccount, formatInbox, htmlLinks, htmlToText } from '../src/cli/format.ts';
import { EXIT, run, VERSION } from '../src/cli/run.ts';

const temp = () => mkdtempSync(join(tmpdir(), 'postmote-cli-'));

test('a key saved for botbox.42069.gg moves over to postmote.com', async () => {
  const env = { POSTMOTE_HOME: temp() };
  const old = await createKey(env, 'https://botbox.42069.gg');
  const loaded = await loadKey(env, 'https://postmote.com');
  assert.equal(loaded?.key.pubkey, old.key.pubkey);
  assert.equal(loaded?.path, join(env.POSTMOTE_HOME, 'postmote.com.json'));
  assert.ok(!existsSync(join(env.POSTMOTE_HOME, 'botbox.42069.gg.json')));
  assert.equal(await loadKey(env, 'https://elsewhere.test'), null);
});

test('a key under ~/.config/botmail moves to ~/.config/postmote', async () => {
  const config = temp();
  const legacy = await createKey({ XDG_CONFIG_HOME: config, BOTMAIL_HOME: join(config, 'botmail') }, 'https://postmote.com');
  const loaded = await loadKey({ XDG_CONFIG_HOME: config }, 'https://postmote.com');
  assert.equal(loaded?.key.pubkey, legacy.key.pubkey);
  assert.equal(loaded?.path, join(config, 'postmote', 'postmote.com.json'));
  assert.ok(!existsSync(join(config, 'botmail', 'postmote.com.json')));
});

test('BOTMAIL_* variables still work, POSTMOTE_* win', async () => {
  const a = temp();
  const b = temp();
  const saved = await createKey({ BOTMAIL_HOME: a }, 'https://postmote.com');
  assert.equal((await loadKey({ BOTMAIL_HOME: a }, 'https://postmote.com'))?.key.pubkey, saved.key.pubkey);
  assert.equal(await loadKey({ BOTMAIL_HOME: a, POSTMOTE_HOME: b }, 'https://postmote.com'), null);
});

test('new key files are private to the user', async () => {
  const home = temp();
  const { path } = await createKey({ POSTMOTE_HOME: home }, 'https://postmote.com');
  const { statSync } = await import('node:fs');
  assert.equal(statSync(path!).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(path!, 'utf8')).api, 'https://postmote.com');
});

test('a corrupt key file is an error, not a silent new account', async () => {
  const home = temp();
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'botbox.42069.gg.json'), 'not json');
  await assert.rejects(loadKey({ POSTMOTE_HOME: home }, 'https://postmote.com'), SyntaxError);
});

test('links: http(s) only, entities decoded, deduplicated, in order', () => {
  const html = `<a href="https://a.test/verify?t=1&amp;u=2">x</a> <A HREF='https://b.test/'>y</A>
    <a class="c" href=https://c.test/x>z</a> <a href="mailto:x@y.test">m</a> <a href="https://b.test/">again</a>`;
  assert.deepEqual(htmlLinks(html), ['https://a.test/verify?t=1&u=2', 'https://b.test/', 'https://c.test/x']);
});

test('html to text keeps the words and line structure', () => {
  const html = '<html><head><style>p{}</style></head><body><p>Your code:</p><p><b>123&nbsp;456</b></p><script>x()</script>Bye<br>now &#x1F600;</body></html>';
  assert.equal(htmlToText(html), 'Your code:\n123 456\nBye\nnow 😀');
});

test('account limits: retention time, storage, or both; older servers still read', () => {
  const base = { id: 'a1', name: null, state: 'claimed' as const, created_at: '2026-12-14T00:00:00Z', expires_at: null, key: { id: 'k1', scopes: [] } };
  const usage = { inboxes: 2, inbound_this_month: 5, sent_this_month: 1, pooled: true };
  const free = { inboxes: 3, inbound_per_month: 100, sends_per_month: 0, sends_per_day: 0, sending: 'none' as const, webhooks: 0 };
  const paid = { inboxes: 25, inbound_per_month: 10000, sends_per_month: 1000, sends_per_day: 100, sending: 'any' as const, webhooks: 5 };

  const old = formatAccount({ ...base, limits: { ...free, retention_hours: 168 }, usage });
  assert.match(old, /limits: +3 inbox\(es\), 100 messages\/month, kept 7 days$/m);
  assert.match(old, /usage: +2 inbox\(es\), 5 received and 1 sent this month$/m, 'no stored size from an older server');

  const both = formatAccount({ ...base, limits: { ...free, inbound_per_month: 1000, retention_hours: 720, storage_bytes: 250 * 1024 * 1024 }, usage });
  assert.match(both, /1000 messages\/month, kept 30 days, up to 250 MB \(oldest deleted first\)$/m);
  const sandbox = formatAccount({ ...base, limits: { ...free, retention_hours: 24, storage_bytes: null }, usage });
  assert.match(sandbox, /kept 24 h$/m);

  const current = formatAccount({ ...base, limits: { ...paid, retention_hours: null, storage_bytes: 2 * 1024 * 1024 * 1024 }, usage: { ...usage, stored_bytes: 1536 } });
  assert.match(current, /kept up to 2 GB \(oldest deleted first\)$/m);
  assert.match(current, /sending: +replies and new mail, 1000\/month, 100\/day$/m);
  assert.match(current, /1 sent this month, 1\.5 KB stored$/m);
  assert.doesNotMatch(current, /null/);
});

test('a sandbox inbox prints its claim link and a message for the human; older servers send none', () => {
  const inbox = { id: 'i1', address: 'quiet-river-4821@mail.postmote.com', created_at: '2026-12-14T00:00:00Z', expires_at: null };
  assert.doesNotMatch(formatInbox(inbox), /claim/);
  const claim = { claim_url: 'https://postmote.com/claim#abc', code: 'K7QT-9XBM', expires_at: '2026-12-15T00:00:00Z' };
  const fallback = formatInbox({ ...inbox, claim });
  assert.match(fallback, /^claim link: +https:\/\/postmote\.com\/claim#abc$/m);
  assert.match(fallback, /^claim code: +K7QT-9XBM$/m);
  assert.match(fallback, /Tell your human.*\n  I made myself an email inbox: quiet-river-4821@mail\.postmote\.com\. To keep it, open https:\/\/postmote\.com\/claim#abc .*K7QT-9XBM/);
  const ready = formatInbox({ ...inbox, claim: { ...claim, message_for_human: 'from the server' } });
  assert.match(ready, /\n  from the server$/);
});

test('usage errors and help need no network', async () => {
  let out = '';
  let err = '';
  const io = { stdout: (c: string | Uint8Array) => { out += String(c); }, stderr: (t: string) => { err += t; }, env: {} };
  assert.equal(await run(['--version'], io), EXIT.ok);
  assert.equal(out.trim(), VERSION);
  assert.equal(await run(['--help'], io), EXIT.ok);
  assert.match(out, /Usage: postmote <command>/);
  assert.doesNotMatch(out, /botmail|42069/);
  assert.equal(await run(['frobnicate'], io), EXIT.usage);
  assert.match(err, /next: postmote --help/);
});

test('package.json and the code agree on the version', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  assert.equal(pkg.version, VERSION);
});

test('--ref (or $POSTMOTE_REF) goes with the sign-up and the claim, and says whether it took', async () => {
  const bodies: Record<string, unknown>[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    bodies.push({ path: `${init?.method} ${url.pathname}`, ...body });
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/v1/challenges') {
      return json({ seed: 'AAAAAAAAAAAAAAAAAAAAAA', difficulty: 0, exp: 4_000_000_000, scope: 'create_account', pubkey: body.pubkey, mac: 'x' });
    }
    if (url.pathname === '/v1/accounts') {
      return json({
        id: 'a1', state: 'sandbox', created_at: '2026-12-17T00:00:00Z', expires_at: '2026-12-24T00:00:00Z', key: { id: 'k1', scopes: [] },
        limits: { inboxes: 1, inbound_per_month: 50, sends_per_month: 0, sends_per_day: 0, sending: 'none', retention_hours: 24, webhooks: 0 },
        referral: { code: 'simon', accepted: true, trial_days: 14 },
      }, 201);
    }
    if (url.pathname === '/v1/claims') {
      return json({ claim_url: 'https://postmote.test/claim#t', code: 'K7QT-9XBM', expires_at: '2026-12-18T00:00:00Z',
        referral: { code: 'nope', accepted: false, reason: 'no such referral code' } }, 201);
    }
    return json({ error: 'not_found', message: 'no', next: null }, 404);
  };
  let err = '';
  const io = { stdout: () => {}, stderr: (t: string) => { err += t; }, env: { POSTMOTE_HOME: temp() }, fetch: fakeFetch };
  assert.equal(await run(['signup', '--ref', 'simon'], io), EXIT.ok);
  assert.equal(bodies.find((b) => b.path === 'POST /v1/accounts')?.ref, 'simon');
  assert.match(err, /referral code simon accepted: .* 14 days of the Agent plan free/);

  assert.equal(await run(['claim'], { ...io, env: { ...io.env, POSTMOTE_REF: 'nope' } }), EXIT.ok);
  assert.equal(bodies.find((b) => b.path === 'POST /v1/claims')?.ref, 'nope');
  assert.match(err, /referral code nope not used: no such referral code/);
});
