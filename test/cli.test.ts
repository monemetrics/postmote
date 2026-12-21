import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createKey, loadKey } from '../src/cli/credentials.ts';
import { formatAccount, formatDomain, formatInbox, htmlLinks, htmlToText } from '../src/cli/format.ts';
import { exportKey, generateKey } from '../src/keys.ts';
import type { Domain } from '../src/types.ts';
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

test('npm package, Python SDK and Claude Code plugin share one version', () => {
  const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const versions = {
    'package.json': (JSON.parse(read('package.json')) as { version: string }).version,
    '.claude-plugin/plugin.json': (JSON.parse(read('.claude-plugin/plugin.json')) as { version: string }).version,
    'python/pyproject.toml': /^version = "([^"]+)"$/m.exec(read('python/pyproject.toml'))?.[1],
    'python/src/postmote/version.py': /^VERSION = "([^"]+)"$/m.exec(read('python/src/postmote/version.py'))?.[1],
  };
  for (const [file, version] of Object.entries(versions)) assert.equal(version, VERSION, `${file} is at ${version}, src/version.ts at ${VERSION}`);
});

const domain = (over: Partial<Domain> = {}): Domain => ({
  id: '5f0c6a4e-1d2b-4c3a-9e8f-7a6b5c4d3e2f', name: 'agents.acme.test', status: 'pending', receiving: false, sending: false,
  checks: { ownership: false, mx: null, dkim: null }, problem: 'the TXT record at _postmote.agents.acme.test is missing or different',
  records: [
    { type: 'TXT', name: '_postmote.agents.acme.test', value: 'postmote-verify=abc', purpose: 'ownership', required: true, ok: false },
    { type: 'MX', name: 'agents.acme.test', value: 'mx.postmote.com', priority: 10, purpose: 'receiving', required: true, ok: null },
    { type: 'TXT', name: '_dmarc.agents.acme.test', value: 'v=DMARC1; p=none', purpose: 'dmarc', required: false, ok: null },
  ],
  mx_found: null, created_at: '2026-12-21T10:00:00.000Z', verified_at: null, checked_at: null, ends_at: null,
  next: 'Set every record marked required at the DNS provider, then POST /v1/domains/:id/check', ...over,
});

test('a domain prints its state, every record with what was seen, and what to do', () => {
  const text = formatDomain(domain({ warning: 'agents.acme.test already receives mail at mx.google.test.' }));
  assert.match(text, /^domain: +agents\.acme\.test$/m);
  assert.match(text, /state: +pending: not verified yet/);
  assert.match(text, /^warning: agents\.acme\.test already receives mail/m);
  assert.match(text, /^problem: the TXT record/m);
  assert.match(text, /TXT   _postmote\.agents\.acme\.test  postmote-verify=abc\n +ownership: MISSING/);
  assert.match(text, /MX    agents\.acme\.test  10 mx\.postmote\.com\n +receiving: not checked/);
  assert.match(text, /DMARC, optional: -/);
  assert.match(text, /^next: Set every record/m);
  assert.match(formatDomain(domain({ status: 'active', receiving: true, sending: true })), /state: +active: receives and sends/);
  assert.match(formatDomain(domain({ status: 'active', receiving: true })), /sends once the DKIM records are found/);
  assert.match(formatDomain(domain({ status: 'lapsed', ends_at: '2027-01-20T00:00:00.000Z' })), /lapsed: receives until 2027-01-20/);
});

test('domain commands: add, list, inbox create --domain; usage errors before the network', async () => {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(url));
    const body = init?.body ? JSON.parse(Buffer.from(init.body as Uint8Array).toString()) : undefined;
    calls.push({ method: init?.method ?? 'GET', path: pathname, body });
    if (pathname === '/v1/domains' && init?.method === 'POST') return json(domain({ name: body.name }), 201);
    if (pathname === '/v1/domains') return json({ domains: [domain({ status: 'active', receiving: true, sending: true })] });
    if (pathname === '/v1/inboxes') return json({ id: '9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b', address: `${body.local_part}@${body.domain}`, created_at: '2026-12-21T10:00:00.000Z', expires_at: null }, 201);
    return json({ error: 'not_found', message: 'no', next: null, docs: null }, 404);
  };
  let out = '';
  let err = '';
  const io = {
    stdout: (c: string | Uint8Array) => { out += String(c); }, stderr: (t: string) => { err += t; },
    env: { POSTMOTE_KEY: JSON.stringify(exportKey(generateKey())), POSTMOTE_HOME: temp() }, fetch: fetch as typeof globalThis.fetch,
  };
  const api = ['--api', 'https://postmote.test'];

  assert.equal(await run(['domain', 'add', 'Agents.Acme.test', ...api], io), EXIT.ok);
  assert.deepEqual(calls.at(-1), { method: 'POST', path: '/v1/domains', body: { name: 'Agents.Acme.test' } });
  assert.match(out, /DNS records:/);
  assert.match(err, /postmote domain check/);

  out = '';
  assert.equal(await run(['domains', ...api], io), EXIT.ok);
  assert.match(out, /active: receives and sends/);

  out = '';
  assert.equal(await run(['inbox', 'create', '--domain', 'agents.acme.test', '--local-part', 'support', ...api], io), EXIT.ok);
  assert.deepEqual(calls.at(-1)?.body, { local_part: 'support', domain: 'agents.acme.test' });
  assert.match(out, /support@agents\.acme\.test/);

  const before = calls.length;
  assert.equal(await run(['domain', 'add', ...api], io), EXIT.usage);
  assert.equal(await run(['domain', 'list', '--domain', 'x', ...api], io), EXIT.usage);
  assert.equal(calls.length, before, 'no request for a usage error');
  assert.match(err, /domain add takes 1 argument/);
});

test('the account shows the domain limit when the plan has one', () => {
  const limits = { inboxes: 25, inbound_per_month: 10_000, sends_per_month: 3000, sends_per_day: 300, sending: 'any' as const, retention_hours: null, storage_bytes: 2 ** 31, webhooks: 5 };
  const account = { id: 'a', state: 'claimed' as const, created_at: 'x', expires_at: null, key: { id: 'k', scopes: [] } };
  assert.match(formatAccount({ ...account, limits: { ...limits, domains: 1 } }), /^domains: +1 of your human's own/m);
  assert.doesNotMatch(formatAccount({ ...account, limits: { ...limits, domains: 0 } }), /domains:/);
  assert.doesNotMatch(formatAccount({ ...account, limits }), /domains:/, 'older servers send no domains');
});
