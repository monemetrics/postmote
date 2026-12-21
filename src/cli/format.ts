// Plain-text output, written for an agent reading a terminal: compact, labelled, no colour.

import type { Account, Claim, CreatedAccount, Domain, DomainRecord, Inbox, Limits, Message, MessageSummary, SendResult } from '../index.ts';

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** Every distinct http(s) link in the HTML, in order. */
export function htmlLinks(html: string): string[] {
  const links = new Set<string>();
  for (const match of html.matchAll(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const href = decodeEntities((match[1] ?? match[2] ?? match[3] ?? '').trim());
    if (/^https?:\/\//i.test(href)) links.add(href);
  }
  return [...links];
}

/** Rough HTML to text, for messages without a text part. */
export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(script|style|head)\b[\s\S]*?<\/\1\s*>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|tr|li|h[1-6]|table)\s*>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/[ \t\f\v ]+/g, ' '),
  )
    .split('\n').map((line) => line.trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const fields = (rows: [string, unknown][]) =>
  rows.filter(([, value]) => value !== undefined).map(([name, value]) => `${`${name}:`.padEnd(12)}${value ?? '-'}`).join('\n');

/** 1536 → "1.5 KB", 104857600 → "100 MB". */
export function formatBytes(value: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit++; }
  return `${Number.isInteger(size) ? size : size.toFixed(1)} ${units[unit]}`;
}

/** How long received mail stays: a fixed time, until the plan's storage is full, or whichever comes first. */
export function formatRetention(limits: Limits): string {
  const { retention_hours: hours, storage_bytes: bytes } = limits;
  const time = hours === null || hours === undefined ? undefined : hours >= 48 && hours % 24 === 0 ? `${hours / 24} days` : `${hours} h`;
  const size = bytes === null || bytes === undefined ? undefined : `up to ${formatBytes(bytes)} (oldest deleted first)`;
  if (time === undefined && size === undefined) return 'kept until deleted';
  return `kept ${[time, size].filter((part) => part !== undefined).join(', ')}`;
}

export function formatAccount(account: Account | CreatedAccount): string {
  const rows: [string, unknown][] = [
    ['account', account.id],
    ['state', account.state],
    ['expires', account.expires_at ?? 'never'],
    ['limits', `${account.limits.inboxes} inbox(es), ${account.limits.inbound_per_month} messages/month, ${formatRetention(account.limits)}`],
    ['sending', account.limits.sending === 'none' ? 'receive only'
      : `${account.limits.sending === 'any' ? 'replies and new mail' : 'replies only'}, ${account.limits.sends_per_month}/month, ${account.limits.sends_per_day}/day`],
    ...(account.limits.domains ? [['domains', `${account.limits.domains} of your human's own (postmote domain list)`] as [string, unknown]] : []),
  ];
  if ('usage' in account) {
    const stored = account.usage.stored_bytes === undefined ? '' : `, ${formatBytes(account.usage.stored_bytes)} stored`;
    rows.push(['usage', `${account.usage.inboxes} inbox(es), ${account.usage.inbound_this_month} received and ${account.usage.sent_this_month} sent this month${stored}`]);
  }
  rows.push(['key', `${account.key.id} (${account.key.scopes.join(', ')})`]);
  return fields(rows);
}

const PURPOSE: Record<DomainRecord['purpose'], string> = {
  ownership: 'ownership', receiving: 'receiving', sending: 'sending (DKIM)', bounces: 'bounces', dmarc: 'DMARC',
};

/** A custom domain: its state, the DNS records to set with what the last check saw, and what to do next. */
export function formatDomain(domain: Domain): string {
  const state = domain.status === 'lapsed' ? `lapsed: receives until ${domain.ends_at ?? '?'}, does not send`
    : domain.status === 'pending' ? 'pending: not verified yet'
    : domain.sending === false ? 'active: receives; sends once the DKIM records are found'
    : 'active: receives and sends';
  const seen = (r: DomainRecord) => (r.ok === null ? 'not checked' : r.ok ? 'found' : 'MISSING');
  const records = domain.records.map((r) =>
    `  ${r.type.padEnd(5)} ${r.name}  ${r.priority !== undefined ? `${r.priority} ` : ''}${r.value}\n`
    + `        ${PURPOSE[r.purpose]}${r.required ? '' : ', optional'}: ${r.required ? seen(r) : r.ok === null ? '-' : seen(r)}`);
  return [
    fields([['domain', domain.name], ['id', domain.id], ['state', state], ['checked', domain.checked_at ?? 'not yet']]),
    ...(domain.warning ? [`warning: ${domain.warning}`] : []),
    ...(domain.problem ? [`problem: ${domain.problem}`] : []),
    'DNS records:',
    ...records,
    `next: ${domain.next}`,
  ].join('\n');
}

/** One line per domain, for lists. */
export function formatDomainLine(domain: Domain): string {
  return `${domain.id}  ${domain.name}  ${domain.status}${domain.receiving ? ', receiving' : ''}${domain.sending ? ', sending' : ''}${domain.problem ? `  (${domain.problem})` : ''}`;
}

export function formatSent(sent: SendResult): string {
  return fields([
    ['sent', sent.id],
    ['status', sent.status],
    ['from', sent.from],
    ['to', sent.to.join(', ')],
    ['quota', `${sent.quota.month_used} of ${sent.quota.month_limit} this month, ${sent.quota.day_used} of ${sent.quota.day_limit} today`],
  ]);
}

export function formatInbox(inbox: Inbox): string {
  const rows: [string, unknown][] = [['inbox', inbox.id], ['address', inbox.address], ['created', inbox.created_at], ['expires', inbox.expires_at ?? 'never']];
  if (!inbox.claim) return fields(rows);
  rows.push(['claim link', inbox.claim.claim_url], ['claim code', inbox.claim.code]);
  return `${fields(rows)}\n\n${tellYourHuman(inbox.claim, inbox.address)}`;
}

/** The block an agent passes on to its human: the claim link always travels with the address. */
export function tellYourHuman(claim: Claim, address?: string): string {
  const message = claim.message_for_human ?? [
    address ? `I made myself an email inbox: ${address}.` : 'I have a postmote email account.',
    `To keep it, open ${claim.claim_url} , sign in and approve it (check the code is ${claim.code}).`,
  ].join(' ');
  return `Tell your human, with the link (unclaimed, this account expires in 7 days):\n  ${message}`;
}

export function formatInboxLine(inbox: Inbox): string {
  return `${inbox.id}  ${inbox.address}${inbox.expires_at ? `  (expires ${inbox.expires_at})` : ''}`;
}

export function formatSummaryLine(message: MessageSummary): string {
  return `${message.id}  ${message.received_at}  ${message.from}  ${JSON.stringify(message.subject ?? '')}`;
}

/** What the hints in formatMessage tell the reader to do: CLI commands, or MCP tool calls. */
const HINTS = {
  cli: {
    unavailable: 'run `postmote read <message>` again shortly',
    unparseable: 'run `postmote read <message> --raw`',
    more: 'use --json for everything',
  },
  mcp: {
    unavailable: 'call read_message again shortly',
    unparseable: 'the raw message is available over the HTTP API (GET /v1/messages/{id}/raw)',
    more: 'call read_message with a higher max_chars',
  },
};

export function formatMessage(message: Message, options: { maxBody?: number; hints?: keyof typeof HINTS } = {}): string {
  const hints = HINTS[options.hints ?? 'cli'];
  const head = fields([
    ['message', message.id],
    ['from', message.from],
    ['to', message.to],
    ['subject', message.subject ?? ''],
    ['received', message.received_at],
    ['spam score', message.spam_score ?? undefined],
    ['sender', message.sender_verified === true ? 'verified (can be replied to)' : message.sender_verified === false ? 'NOT verified (may be forged)' : undefined],
    ['attachments', message.attachments.length > 0
      ? message.attachments.map((a) => `${a.filename ?? 'unnamed'} (${a.content_type}, ${a.size} bytes)`).join('; ')
      : undefined],
  ]);
  const parts = [head];
  if (message.content_error) {
    parts.push(message.content_error === 'unavailable'
      ? `body: not available right now; ${hints.unavailable}`
      : `body: the MIME is broken; ${hints.unparseable}`);
  }
  let body = message.text?.trim() || (message.html ? htmlToText(message.html) : '');
  const max = options.maxBody ?? 20_000;
  if (body.length > max) body = `${body.slice(0, max)}\n[... ${body.length - max} more characters; ${hints.more}]`;
  if (body) parts.push(`\n${body}`);
  const links = message.html ? htmlLinks(message.html) : [];
  if (links.length > 0) parts.push(`\nlinks:\n${links.map((link) => `  ${link}`).join('\n')}`);
  return parts.join('\n');
}
