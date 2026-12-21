// The postmote CLI. `run` takes argv and an IO object so tests can drive it in-process.

import { parseArgs } from 'node:util';
import { Postmote, PostmoteError, DEFAULT_BASE_URL, type Domain, type Inbox, type WebhookEventType } from '../index.ts';
import { createKey, loadKey, setting, type Env } from './credentials.ts';
import { VERSION } from '../version.ts';
import { formatAccount, formatDomain, formatInbox, formatInboxLine, formatMessage, formatSent, formatSummaryLine, tellYourHuman } from './format.ts';

export { VERSION };

export interface Io {
  stdout: (chunk: string | Uint8Array) => void;
  stderr: (text: string) => void;
  env: Env;
  fetch?: typeof fetch;
  signal?: AbortSignal;
}

export const EXIT = { ok: 0, error: 1, usage: 2, timeout: 3 } as const;

const HELP = `postmote: email inboxes an AI agent creates for itself. No sign-up form, no human needed.

Usage: postmote <command> [options]

Commands:
  inbox create [--local-part NAME] [--domain DOMAIN] [--expires-in SECONDS]
                          Create an inbox and print its address. Creates your account first if
                          there is none (a short proof-of-work, about a second). --domain: on
                          your human's own domain (see domain list), where any NAME works.
  wait [INBOX] [--from SENDER] [--subject TEXT] [--timeout SECONDS] [--since MESSAGE_ID]
                          Wait for the next message and print it whole: sender, subject, text and
                          links. Mail from the last 2 minutes counts, so start it right after
                          submitting a form. Exit code 3 if nothing arrived in time (default 120 s).
  read MESSAGE_ID [--raw] Print one message (--raw: the original MIME).
  messages [INBOX] [--limit N] [--cursor C]
                          List messages, newest first.
  reply MESSAGE_ID --text TEXT [--html HTML] [--from-name NAME]
                          Answer a message you received, from its inbox, to its sender
                          (paid plans; the sender must be verified).
  send [INBOX] --to ADDRESS[,ADDRESS...] --subject TEXT --text TEXT [--html HTML] [--from-name NAME]
                          Write a new message, up to 5 recipients (paid plans). --from-name sets
                          the sender name shown as "NAME (via postmote)" (default "AI agent"); on
                          your human's own domain just "NAME" (default: the bare address).
  sent [--limit N] [--cursor C]
                          What you sent: status, delivered, bounced, spam complaints.
  inbox list              List your inboxes.
  inbox delete INBOX      Delete an inbox and its mail. The address is never reissued.
  events [INBOX]          Print each new message as it arrives, until interrupted.
  account                 Show your account: state, limits, usage, expiry.
  claim [--wait]          Print a link for your human to claim this account: no expiry, higher
                          limits, their plan. --wait: keep running until they approve.
  link [--label NAME] [--wait]
                          With no account yet (or a lost key): print a link for your human to
                          add a new key to their account. --wait: until they decide.
  keys                    List this account's keys.
  webhook add URL [--events LIST]
                          POST events to URL (public https) instead of waiting. Prints the
                          signing secret once: save it. LIST: message.received,inbox.expired,
                          account.claimed (default: all).
  webhook list            List webhooks, with any that were disabled after failing.
  webhook test ID         Send a test event now (also re-enables a disabled webhook).
  webhook deliveries ID   Recent deliveries: status, attempts, last error.
  webhook delete ID       Stop sending to that URL.
  domain add DOMAIN       Add your human's own domain (Domain plan), e.g. agents.acme.com, and
                          print the DNS records to set. Its MX records send all its mail here:
                          ask your human first if it gets mail today (a subdomain is safest).
  domain list             Your human's domains: state, DNS records and what the checks saw.
  domain check [DOMAIN]   Check the DNS records again now, and print what was found.
                          Only your human can remove a domain, on their dashboard.
  signup [--new]          Create the account explicitly (--new: replace the saved key).

INBOX is an inbox id or address; leave it out when you have exactly one inbox.
--from takes an address or a domain (subdomains count): --from github.com

Global options:
  --json                  Print JSON (the API's own shapes) instead of text
  --api URL               API origin (default ${DEFAULT_BASE_URL}, or $POSTMOTE_API_URL)
  -h, --help, --version

Example: sign up somewhere and get the code
  postmote inbox create                     # prints e.g. quiet-river-4821@mail.postmote.com and a claim link
  # ...submit that address in the sign-up form...
  postmote wait --from github.com           # prints the email; read the code or link from it
  postmote wait --since <id printed above>  # the next one, e.g. after "resend code"

Your key is saved in ~/.config/postmote (or $POSTMOTE_HOME); it is your account, keep it.
Unclaimed (sandbox) accounts get 1 inbox, 50 messages a month, 24 h retention, and expire after
7 days: always give your human the claim link along with your address. Docs: <api>/llms.txt`;

class UsageError extends Error {}

/** What to run next, as a CLI command, for API error codes. */
const CLI_NEXT: Record<string, string> = {
  unknown_key: 'postmote signup',
  account_expired: 'postmote signup --new   (the old account and its inboxes are gone)',
  revoked_key: 'postmote signup --new, or ask your human for access',
  inbox_limit: 'postmote inbox list   (use the inbox you have)',
  not_found: 'postmote inbox list',
  address_taken: 'postmote inbox create   (without --local-part for a generated address)',
  local_part_invalid: 'postmote inbox create   (without --local-part for a generated address)',
  local_part_reserved: 'postmote inbox create   (without --local-part for a generated address)',
  invalid_since: 'postmote messages   (pass one of those ids to --since)',
  too_many_waits: 'stop other running `postmote wait` / `postmote events` processes, then retry',
  stale_signature: 'set your system clock correctly, then retry',
  already_claimed: 'postmote account   (a human already owns this account)',
  key_exists: 'postmote account   (this key already has an account)',
  too_many_link_requests: 'retry in an hour',
  rate_limited: 'wait a few seconds, then retry',
  too_many_inboxes_today: 'postmote inbox list   (reuse an inbox you have)',
  webhook_limit: 'postmote webhook list, then postmote webhook delete ID',
  webhook_url_invalid: 'postmote webhook add https://your-public-host/path',
  webhooks_not_in_plan: 'postmote wait INBOX   (or postmote claim, and your human subscribes to a paid plan)',
  sending_not_in_plan: 'postmote account   (sending needs a paid plan: run postmote claim, then ask your human to subscribe; limits.sending reply = only postmote reply MESSAGE_ID)',
  domains_not_in_plan: 'postmote account   (custom domains need the Domain plan: ask your human to subscribe on their dashboard)',
  domain_not_ready: 'postmote domain list   (set the records shown as MISSING, then postmote domain check)',
  domain_not_found: 'postmote domain list',
  domain_limit: 'postmote domain list   (use the domain there; only your human can remove it, on their dashboard)',
  domain_invalid: 'postmote domain add agents.yourcompany.com   (the bare name: no https:// or @)',
  sender_unverified: 'postmote read MESSAGE_ID   (only messages from verified senders can be answered)',
  send_quota: 'postmote account   (shows this month\'s sends)',
  send_daily_limit: 'retry tomorrow',
  message_rejected: 'rewrite the text plainly, then retry',
  recipient_suppressed: 'do not write to that address again',
  send_failed: 'postmote sent   (check it was not sent, then retry)',
};

const OPTIONS = {
  api: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean' },
  'local-part': { type: 'string' },
  'expires-in': { type: 'string' },
  from: { type: 'string' },
  subject: { type: 'string' },
  timeout: { type: 'string' },
  since: { type: 'string' },
  limit: { type: 'string' },
  cursor: { type: 'string' },
  raw: { type: 'boolean' },
  new: { type: 'boolean' },
  wait: { type: 'boolean' },
  label: { type: 'string' },
  events: { type: 'string' },
  to: { type: 'string' },
  text: { type: 'string' },
  html: { type: 'string' },
  'from-name': { type: 'string' },
  domain: { type: 'string' },
} as const;

type OptionName = keyof typeof OPTIONS;
const GLOBAL: OptionName[] = ['api', 'json', 'help', 'version'];

const COMMANDS: Record<string, { options: OptionName[]; positionals: [min: number, max: number] }> = {
  signup: { options: ['new'], positionals: [0, 0] },
  account: { options: [], positionals: [0, 0] },
  'inbox create': { options: ['local-part', 'domain', 'expires-in'], positionals: [0, 0] },
  'inbox list': { options: ['limit', 'cursor'], positionals: [0, 0] },
  'inbox delete': { options: [], positionals: [1, 1] },
  messages: { options: ['limit', 'cursor'], positionals: [0, 1] },
  read: { options: ['raw'], positionals: [1, 1] },
  wait: { options: ['from', 'subject', 'timeout', 'since'], positionals: [0, 1] },
  events: { options: ['since'], positionals: [0, 1] },
  claim: { options: ['wait'], positionals: [0, 0] },
  link: { options: ['label', 'wait'], positionals: [0, 0] },
  keys: { options: [], positionals: [0, 0] },
  reply: { options: ['text', 'html', 'from-name'], positionals: [1, 1] },
  send: { options: ['to', 'subject', 'text', 'html', 'from-name'], positionals: [0, 1] },
  sent: { options: ['limit', 'cursor'], positionals: [0, 0] },
  'webhook add': { options: ['events'], positionals: [1, 1] },
  'webhook list': { options: [], positionals: [0, 0] },
  'webhook test': { options: [], positionals: [1, 1] },
  'webhook deliveries': { options: ['limit'], positionals: [1, 1] },
  'webhook delete': { options: [], positionals: [1, 1] },
  'domain add': { options: [], positionals: [1, 1] },
  'domain list': { options: [], positionals: [0, 0] },
  'domain check': { options: [], positionals: [0, 1] },
};
const ALIASES: Record<string, string> = { whoami: 'account', inboxes: 'inbox list', create: 'inbox create', get: 'read', show: 'read', webhooks: 'webhook list', domains: 'domain list' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function integer(name: string, value: string | undefined, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
    throw new UsageError(`--${name} must be a whole number from ${min} to ${max}`);
  }
  return Number(value);
}

export async function run(argv: string[], io: Io): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (err) {
    io.stderr(`error: ${(err as Error).message}\nnext: postmote --help\n`);
    return EXIT.usage;
  }
  const { values, positionals } = parsed;
  if (values.version) {
    io.stdout(`${VERSION}\n`);
    return EXIT.ok;
  }
  let [first, ...rest] = positionals;
  const alias = first ? ALIASES[first] : undefined;
  if (alias) [first, ...rest] = [...alias.split(' '), ...rest];
  const name = (first === 'inbox' || first === 'webhook' || first === 'domain') && rest[0] ? `${first} ${rest.shift()}` : first;
  if (values.help || !name || name === 'help') {
    io.stdout(`${HELP}\n`);
    return name && name !== 'help' && !COMMANDS[name] ? EXIT.usage : EXIT.ok;
  }
  const command = COMMANDS[name];
  const json = values.json === true;
  const fail = (code: string, message: string, next: string | null, exit: number = EXIT.error) => {
    io.stderr(json ? `${JSON.stringify({ error: code, message, next })}\n` : `error: ${message}\n${next ? `next: ${next}\n` : ''}`);
    return exit;
  };
  if (!command) return fail('unknown_command', `unknown command "${positionals.join(' ')}"`, 'postmote --help', EXIT.usage);

  try {
    const extra = (Object.keys(values) as OptionName[]).filter((o) => !GLOBAL.includes(o) && !command.options.includes(o));
    if (extra.length > 0) throw new UsageError(`${name} does not take ${extra.map((o) => `--${o}`).join(', ')}`);
    const [min, max] = command.positionals;
    if (rest.length < min || rest.length > max) {
      throw new UsageError(max === 0 ? `${name} takes no arguments` : `${name} takes ${min === max ? min : `at most ${max}`} argument(s)`);
    }
    const api = values.api ?? setting(io.env, 'API_URL') ?? DEFAULT_BASE_URL;
    try {
      new URL(api);
    } catch {
      throw new UsageError('--api must be a URL such as https://postmote.com');
    }
    return await execute(name, rest, values, { io, api, json });
  } catch (err) {
    if (err instanceof UsageError) return fail('usage', err.message, 'postmote --help', EXIT.usage);
    if (err instanceof PostmoteError) {
      if (json) {
        io.stderr(`${JSON.stringify({ ...err.toJSON(), cli: CLI_NEXT[err.code] ?? null })}\n`);
        return EXIT.error;
      }
      const lines = [`error: ${err.message} (${err.code}, HTTP ${err.status})`];
      if (CLI_NEXT[err.code]) lines.push(`next: ${CLI_NEXT[err.code]}`);
      else if (err.next) lines.push(`next: ${err.next}`);
      if (err.docs) lines.push(`docs: ${err.docs}`);
      if (err.requestId && err.status >= 500) lines.push(`request id: ${err.requestId}`);
      io.stderr(`${lines.join('\n')}\n`);
      return EXIT.error;
    }
    if (io.signal?.aborted) return EXIT.ok;
    const cause = (err as Error & { cause?: { code?: string } }).cause;
    if (err instanceof TypeError && cause?.code) {
      return fail('network', `cannot reach the API (${cause.code})`, 'check your connection and --api, then retry');
    }
    return fail('unexpected', (err as Error).message, null);
  }
}

interface Context {
  io: Io;
  api: string;
  json: boolean;
}

type Values = { [K in OptionName]?: (typeof OPTIONS)[K]['type'] extends 'string' ? string : boolean };

async function execute(name: string, args: string[], values: Values, { io, api, json }: Context): Promise<number> {
  const { signal } = io;
  const print = (data: unknown, text: string) => io.stdout(`${json ? JSON.stringify(data, null, 2) : text}\n`);
  const note = (text: string) => {
    if (!json) io.stderr(`${text}\n`);
  };

  const clientFor = (key: Awaited<ReturnType<typeof loadKey>>) =>
    new Postmote({ baseUrl: api, key: key!.key, fetch: io.fetch, userAgent: `postmote-cli/${VERSION}` });

  async function signup(client: Postmote) {
    note('creating your account (proof of work, about a second)...');
    return client.signup({ signal });
  }

  /** A client whose key has an account, creating both on first use. */
  async function ready(): Promise<Postmote> {
    const saved = await loadKey(io.env, api);
    if (saved) return clientFor(saved);
    const created = await createKey(io.env, api);
    const client = clientFor(created);
    if (created.created) {
      note(`new key saved to ${created.path}`);
      note('it is your account, with no recovery. If your files last (Claude Code, Codex, your own machine), keep that file where it is: '
        + 'later sessions use it on their own; note its path and your address in your lasting notes, never the key itself. '
        + 'With a secret store but no lasting files, pass its "key" field in as POSTMOTE_KEY. With neither, the key ends with this session: '
        + 'give your human the claim link (`postmote claim`); once claimed, `postmote link` gets a new session back in. Never put the key in chat memory.');
      await signup(client);
    }
    return client;
  }

  /**
   * Runs `fn`; if the key has no account yet (an earlier sign-up was cut short), signs up once,
   * unless the key is waiting for a human to approve a link request.
   */
  async function withAccount<T>(fn: (client: Postmote) => Promise<T>): Promise<T> {
    const client = await ready();
    try {
      return await fn(client);
    } catch (err) {
      if (!(err instanceof PostmoteError) || err.code !== 'unknown_key') throw err;
      const link = await client.linkRequestStatus({ signal }).catch(() => null);
      if (link?.status === 'pending') {
        throw new PostmoteError(409, 'link_pending', `this key is waiting for your human to approve link request ${link.code}`,
          'postmote link --wait', null, null);
      }
      await signup(client);
      return fn(client);
    }
  }

  const sleep = (ms: number) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  });

  async function resolveInbox(client: Postmote, arg: string | undefined): Promise<string> {
    if (arg && UUID.test(arg)) return arg.toLowerCase();
    if (arg) {
      const wanted = arg.toLowerCase();
      for await (const inbox of client.inboxes({ signal })) if (inbox.address === wanted) return inbox.id;
      throw new PostmoteError(404, 'not_found', `you have no inbox ${arg}`, null, null, null);
    }
    const page = await client.listInboxes({ limit: 2, signal });
    if (page.items.length === 1) return page.items[0]!.id;
    if (page.items.length === 0) throw new PostmoteError(404, 'no_inbox', 'you have no inbox yet', 'postmote inbox create', null, null);
    throw new UsageError('you have several inboxes; name one (postmote inbox list shows them)');
  }

  /** A domain by name or id; with none given, the only one there is. */
  async function resolveDomain(client: Postmote, arg: string | undefined): Promise<Domain> {
    const domains = await client.listDomains({ signal });
    const wanted = arg?.toLowerCase().replace(/\.$/, '');
    const found = wanted ? domains.find((d) => d.id === wanted || d.name === wanted) : domains.length === 1 ? domains[0] : undefined;
    if (found) return found;
    if (domains.length === 0) throw new PostmoteError(404, 'domain_not_found', 'your human has no custom domain yet', 'postmote domain add agents.yourcompany.com', null, null);
    if (wanted) throw new PostmoteError(404, 'domain_not_found', `no domain ${arg}`, null, null, null);
    throw new UsageError('there are several domains; name one (postmote domain list shows them)');
  }

  switch (name) {
    case 'domain add': {
      const domain = await withAccount((client) => client.addDomain(args[0]!, { signal }));
      print(domain, formatDomain(domain));
      note('Set the records marked MISSING or "not checked" at the domain\'s DNS provider (or give them to your human), then run: postmote domain check');
      return EXIT.ok;
    }
    case 'domain list': {
      const domains = await withAccount((client) => client.listDomains({ signal }));
      print({ domains }, domains.length === 0 ? 'no custom domains (on the Domain plan: postmote domain add DOMAIN)' : domains.map(formatDomain).join('\n\n'));
      return EXIT.ok;
    }
    case 'domain check': {
      const domain = await withAccount(async (client) => {
        const found = await resolveDomain(client, args[0]);
        await client.checkDomain(found.id, { signal });
        note('checking (a few seconds)...');
        await sleep(5000);
        return client.getDomain(found.id, { signal });
      });
      print(domain, formatDomain(domain));
      return EXIT.ok;
    }
    case 'signup': {
      let saved = values.new ? null : await loadKey(io.env, api);
      if (!saved) {
        saved = await createKey(io.env, api, { replace: values.new });
        if ('created' in saved && saved.created) note(`new key saved to ${saved.path}`);
      }
      const account = await signup(clientFor(saved));
      print(account, formatAccount(account));
      return EXIT.ok;
    }
    case 'account': {
      const account = await withAccount((client) => client.account({ signal }));
      print(account, formatAccount(account));
      return EXIT.ok;
    }
    case 'inbox create': {
      const inbox = await withAccount((client) =>
        client.createInbox({
          localPart: values['local-part'],
          ...(values.domain ? { domain: values.domain } : {}),
          expiresIn: integer('expires-in', values['expires-in'], 60, 10 * 365 * 24 * 3600),
          signal,
        }));
      print(inbox, formatInbox(inbox));
      note(inbox.claim
        ? `next: use ${inbox.address}, then run: postmote wait. Whenever you mention the address to your human, include the claim link and code above.`
        : `next: use ${inbox.address}, then run: postmote wait`);
      return EXIT.ok;
    }
    case 'inbox list': {
      const page = await withAccount((client) =>
        client.listInboxes({ limit: integer('limit', values.limit, 1, 100), cursor: values.cursor, signal }));
      print({ inboxes: page.items, next_cursor: page.next_cursor }, page.items.length === 0
        ? 'no inboxes yet (postmote inbox create)'
        : page.items.map((inbox: Inbox) => formatInboxLine(inbox)).join('\n') + (page.next_cursor ? `\nmore: --cursor ${page.next_cursor}` : ''));
      return EXIT.ok;
    }
    case 'inbox delete': {
      await withAccount(async (client) => client.deleteInbox(await resolveInbox(client, args[0]), { signal }));
      print({ deleted: true }, 'deleted');
      return EXIT.ok;
    }
    case 'messages': {
      const page = await withAccount(async (client) =>
        client.listMessages(await resolveInbox(client, args[0]), {
          limit: integer('limit', values.limit, 1, 100), cursor: values.cursor, signal,
        }));
      print({ messages: page.items, next_cursor: page.next_cursor }, page.items.length === 0
        ? 'no messages'
        : page.items.map(formatSummaryLine).join('\n') + (page.next_cursor ? `\nmore: --cursor ${page.next_cursor}` : ''));
      return EXIT.ok;
    }
    case 'read': {
      const id = args[0]!;
      if (!UUID.test(id)) throw new UsageError('read takes a message id (see postmote messages)');
      if (values.raw) {
        io.stdout(await withAccount((client) => client.rawMessage(id, { signal })));
        return EXIT.ok;
      }
      const message = await withAccount((client) => client.getMessage(id, { signal }));
      print(message, formatMessage(message));
      return EXIT.ok;
    }
    case 'wait': {
      const timeout = integer('timeout', values.timeout, 0, 24 * 3600) ?? 120;
      const since = values.since;
      if (since !== undefined && !UUID.test(since) && Number.isNaN(Date.parse(since))) {
        throw new UsageError('--since takes a message id or an ISO 8601 time');
      }
      const message = await withAccount(async (client) => {
        const inbox = await resolveInbox(client, args[0]);
        note(`waiting up to ${timeout} s...`);
        return client.wait(inbox, { timeout, from: values.from, subjectContains: values.subject, since, signal });
      });
      if (!message) {
        if (json) io.stdout('null\n');
        note(`no matching message within ${timeout} s. Run the same command again to keep waiting.`);
        return EXIT.timeout;
      }
      print(message, formatMessage(message));
      note(`\nnext message: postmote wait --since ${message.id}`);
      return EXIT.ok;
    }
    case 'claim': {
      const client = await ready();
      const claim = await client.createClaim({ signal });
      print(claim, `claim link: ${claim.claim_url}\ncode:       ${claim.code}\nexpires:    ${claim.expires_at}\n\n${tellYourHuman(claim)}`);
      note('Give your human the link with your address. The page shows the same code, so they can check it is you.');
      if (!values.wait) {
        note('Run `postmote account` later: state becomes "claimed" once they approve.');
        return EXIT.ok;
      }
      note('waiting for approval (Ctrl-C to stop)...');
      for (;;) {
        const account = await client.account({ signal });
        if (account.state !== 'sandbox') {
          print(account, `\n${formatAccount(account)}`);
          return EXIT.ok;
        }
        if (Date.parse(claim.expires_at) <= Date.now()) {
          note('the claim link expired; run `postmote claim` again');
          return EXIT.timeout;
        }
        await sleep(5000);
      }
    }
    case 'link': {
      const saved = await loadKey(io.env, api);
      let client: Postmote;
      if (saved) {
        client = clientFor(saved);
      } else {
        const created = await createKey(io.env, api);
        if (created.created) note(`new key saved to ${created.path}`);
        client = clientFor(created);
      }
      const existing = await client.linkRequestStatus({ signal }).catch((err: unknown) => {
        if (err instanceof PostmoteError && err.code === 'not_found') return null;
        throw err;
      });
      let code: string;
      let expires: string;
      if (existing?.status === 'pending') {
        code = existing.code;
        expires = existing.expires_at;
        note(`a link request is already pending (code ${code}); the link was printed when it was created.`);
      } else {
        const link = await client.createLinkRequest({ label: values.label, signal });
        code = link.code;
        expires = link.expires_at;
        print(link, `link:    ${link.link_url}\ncode:    ${link.code}\nexpires: ${link.expires_at}`);
        note('Give your human the link. They choose whether this key becomes a new agent or joins one of theirs.');
      }
      if (!values.wait) {
        note('Run `postmote link --wait` to wait for the decision; other commands work once it is approved.');
        return EXIT.ok;
      }
      note('waiting for your human (Ctrl-C to stop)...');
      for (;;) {
        const status = await client.linkRequestStatus({ signal });
        if (status.status === 'approved') {
          const account = await client.account({ signal });
          print(account, `\napproved (${status.outcome === 'joined' ? 'joined an existing agent account' : 'new agent account'})\n${formatAccount(account)}`);
          return EXIT.ok;
        }
        if (status.status !== 'pending') {
          note(`the link request was ${status.status}${status.status === 'expired' ? ` (it was valid until ${expires})` : ''}`);
          return EXIT.error;
        }
        await sleep(5000);
      }
    }
    case 'keys': {
      const keys = await withAccount((client) => client.listKeys({ signal }));
      print({ keys }, keys.map((k) =>
        `${k.id}  ${k.fingerprint}  ${k.label ?? '-'}  ${k.revoked_at ? `revoked ${k.revoked_at}` : k.scopes.join(',')}`).join('\n'));
      return EXIT.ok;
    }
    case 'webhook add': {
      const events = values.events?.split(',').map((e) => e.trim()).filter(Boolean) as WebhookEventType[] | undefined;
      const hook = await withAccount((client) => client.createWebhook({ url: args[0]!, ...(events ? { events } : {}), signal }));
      print(hook, [
        `webhook:   ${hook.id}`,
        `url:       ${hook.url}`,
        `events:    ${hook.events.join(', ')}`,
        `secret:    ${hook.secret}`,
        'Save the secret now; it is not shown again. Each POST has webhook-id, webhook-timestamp and',
        'webhook-signature headers (Standard Webhooks); check them with the secret before trusting the body.',
        `next: postmote webhook test ${hook.id}`,
      ].join('\n'));
      return EXIT.ok;
    }
    case 'webhook list': {
      const hooks = await withAccount((client) => client.listWebhooks({ signal }));
      print({ webhooks: hooks }, hooks.length === 0 ? 'no webhooks' : hooks.map((h) =>
        `${h.id}  ${h.url}  ${h.events.join(',')}${h.disabled_at ? `  DISABLED since ${h.disabled_at}` : h.failing_since ? `  failing since ${h.failing_since}` : ''}`).join('\n'));
      return EXIT.ok;
    }
    case 'webhook test': {
      const result = await withAccount((client) => client.testWebhook(args[0]!, { signal }));
      print(result, `test event queued (delivery ${result.delivery_id})\nnext: postmote webhook deliveries ${args[0]}`);
      return EXIT.ok;
    }
    case 'webhook deliveries': {
      const limit = integer('limit', values.limit, 1, 100);
      const deliveries = await withAccount((client) => client.webhookDeliveries(args[0]!, { ...(limit ? { limit } : {}), signal }));
      print({ deliveries }, deliveries.length === 0 ? 'no deliveries yet' : deliveries.map((d) =>
        `${d.created_at}  ${d.event}  ${d.status}  attempts ${d.attempts}${d.last_response_status ? `  HTTP ${d.last_response_status}` : ''}` +
        `${d.last_error ? `  ${d.last_error}` : ''}${d.next_attempt_at ? `  next try ${d.next_attempt_at}` : ''}`).join('\n'));
      return EXIT.ok;
    }
    case 'webhook delete': {
      await withAccount((client) => client.deleteWebhook(args[0]!, { signal }));
      print({ ok: true }, 'deleted');
      return EXIT.ok;
    }
    case 'reply': {
      if (!values.text) throw new UsageError('reply needs --text');
      const result = await withAccount((client) => client.reply(args[0]!, {
        text: values.text!, ...(values.html ? { html: values.html } : {}), ...(values['from-name'] ? { fromName: values['from-name'] } : {}), signal,
      }));
      print(result, formatSent(result));
      return EXIT.ok;
    }
    case 'send': {
      if (!values.to || !values.subject || !values.text) throw new UsageError('send needs --to, --subject and --text');
      const to = values.to.split(',').map((a) => a.trim()).filter(Boolean);
      const result = await withAccount(async (client) => client.send(await resolveInbox(client, args[0]), {
        to, subject: values.subject!, text: values.text!, ...(values.html ? { html: values.html } : {}),
        ...(values['from-name'] ? { fromName: values['from-name'] } : {}), signal,
      }));
      print(result, formatSent(result));
      return EXIT.ok;
    }
    case 'sent': {
      const limit = integer('limit', values.limit, 1, 100);
      const page = await withAccount((client) => client.listSent({ ...(limit ? { limit } : {}), cursor: values.cursor, signal }));
      print({ sent: page.items, next_cursor: page.next_cursor }, page.items.length === 0 ? 'nothing sent yet' : [
        ...page.items.map((m) => `${m.id}  ${m.created_at}  ${m.kind}  ${m.status}  to ${m.to.join(',')}` +
          `${m.delivered ? `  delivered ${m.delivered}` : ''}${m.bounced ? `  BOUNCED ${m.bounced}` : ''}${m.complained ? `  SPAM REPORTS ${m.complained}` : ''}`),
        ...(page.next_cursor ? [`more: postmote sent --cursor ${page.next_cursor}`] : []),
      ].join('\n'));
      return EXIT.ok;
    }
    case 'events': {
      return withAccount(async (client) => {
        const inbox = await resolveInbox(client, args[0]);
        note('printing new messages as they arrive (Ctrl-C to stop)...');
        for await (const message of client.events(inbox, { since: values.since, signal })) {
          io.stdout(`${json ? JSON.stringify(message) : formatSummaryLine(message)}\n`);
        }
        return EXIT.ok;
      });
    }
  }
  throw new UsageError(`unknown command ${name}`);
}
