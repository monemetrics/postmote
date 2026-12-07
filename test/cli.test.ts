import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createKey, loadKey } from '../src/cli/credentials.ts';
import { htmlLinks, htmlToText } from '../src/cli/format.ts';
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
