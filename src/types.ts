// Response shapes of the postmote API (v1). Timestamps are ISO 8601 strings.

export type Scope = 'inbox:create' | 'inbox:read' | 'send' | 'webhook:manage' | 'account:admin';
export type AccountState = 'sandbox' | 'claimed' | 'suspended';

export interface Limits {
  inboxes: number;
  inbound_per_month: number;
  /** Sent messages a month (each recipient counts), shared by the human's agents. */
  sends_per_month: number;
  sends_per_day: number;
  /** none: receive only (sandbox and Free); any: replies and new mail (Agent plan); reply: replies only (no plan uses it now). */
  sending: 'none' | 'reply' | 'any';
  /** Received mail older than this is deleted; null: no time limit (Agent plan). storage_bytes applies as well. */
  retention_hours: number | null;
  /**
   * Stored mail, shared by the human's agents; past it the oldest messages are deleted first.
   * null: no size limit (unclaimed accounts). Absent from servers older than this field.
   */
  storage_bytes?: number | null;
  /** Webhook endpoints allowed; 0 below the Agent plan. */
  webhooks: number;
}

export interface Account {
  id: string;
  name: string | null;
  state: AccountState;
  limits: Limits;
  created_at: string;
  /** sandbox accounts expire unless a human claims them */
  expires_at: string | null;
  /** For a claimed account, the pool shared by all agents of its human (`pooled: true`). */
  usage: {
    inboxes: number; inbound_this_month: number; sent_this_month: number;
    /** Raw size of the mail kept now. Absent from servers older than this field. */
    stored_bytes?: number;
    pooled: boolean;
  };
  key: { id: string; scopes: Scope[] };
}

/** What POST /v1/accounts returns. */
export interface CreatedAccount {
  id: string;
  state: AccountState;
  limits: Limits;
  created_at: string;
  expires_at: string | null;
  key: { id: string; scopes: Scope[] };
  /** Only when a referral code was sent. */
  referral?: Referral;
}

/** Whether a referral code took: the human who claims the account then gets `trial_days` of the Agent plan free. */
export interface Referral {
  code: string;
  accepted: boolean;
  trial_days?: number;
  /** Why it didn't take */
  reason?: string;
}

export interface Inbox {
  id: string;
  address: string;
  created_at: string;
  expires_at: string | null;
  /**
   * Only in the answer to creating a sandbox account's inbox: the link for your human to claim
   * the account. Whenever you tell your human the address, include the link and the code.
   */
  claim?: Claim;
}

export interface MessageSummary {
  id: string;
  inbox_id: string;
  /** address in the From header; anyone can forge it */
  from: string;
  to: string;
  subject: string | null;
  received_at: string;
  size: number;
  spam_score: number | null;
  /** DMARC, SPF or DKIM vouched for `from`; null when not checked. Replies need true. */
  sender_verified: boolean | null;
}

export interface Message extends MessageSummary {
  /** Date header */
  date: string | null;
  headers: { name: string; value: string }[];
  text: string | null;
  html: string | null;
  attachments: { filename: string | null; content_type: string; size: number }[];
  /** null normally; `unavailable`: retry getMessage; `unparseable`: use rawMessage */
  content_error: null | 'unavailable' | 'unparseable';
}

export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}

export interface Claim {
  claim_url: string;
  /** shown on the claim page too, so the human can check it is this agent */
  code: string;
  expires_at: string;
  /** A ready message for the human with the link and the code. Absent from older servers. */
  message_for_human?: string;
  /** Only when a referral code was sent. */
  referral?: Referral;
}

export interface LinkRequest {
  link_url: string;
  code: string;
  expires_at: string;
}

export interface LinkRequestStatus {
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  code: string;
  created_at: string;
  expires_at: string;
  outcome: 'new_account' | 'joined' | null;
  account_id: string | null;
}

export interface Key {
  id: string;
  fingerprint: string;
  pubkey: string;
  scopes: Scope[];
  label: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export type WebhookEventType = 'message.received' | 'inbox.expired' | 'account.claimed';

export interface Webhook {
  id: string;
  url: string;
  events: WebhookEventType[];
  created_at: string;
  /** Set after every delivery failed for 3 days; `testWebhook` turns it back on. */
  disabled_at: string | null;
  failing_since: string | null;
}

export interface CreatedWebhook extends Webhook {
  /** `whsec_...`: shown once. */
  secret: string;
}

export interface WebhookDelivery {
  id: string;
  event: WebhookEventType | 'webhook.test';
  status: 'pending' | 'delivered' | 'failed' | 'skipped';
  attempts: number;
  last_response_status: number | null;
  last_error: string | null;
  created_at: string;
  next_attempt_at: string | null;
  finished_at: string | null;
}

/** What a webhook POST carries. `data.message` is set for message.received. */
export interface WebhookEvent {
  type: WebhookEventType | 'webhook.test';
  timestamp: string;
  data: {
    message?: MessageSummary & {
      text: string | null;
      html: string | null;
      truncated: boolean;
      attachments: { filename: string | null; content_type: string; size: number }[];
      content_error: 'unavailable' | 'unparseable' | null;
      url: string;
    };
    inbox?: { id: string; address: string; expires_at: string };
    account_id?: string;
    claimed_at?: string;
    webhook_id?: string;
  };
}

export interface SentMessage {
  id: string;
  kind: 'reply' | 'new';
  inbox_id: string;
  /** For a reply: the id of the message answered. */
  in_reply_to: string | null;
  from: string;
  to: string[];
  /** sent: handed to the mail provider. rejected: refused by our spam filter. failed: not sent. */
  status: 'sending' | 'sent' | 'rejected' | 'failed';
  error: string | null;
  created_at: string;
  sent_at: string | null;
  /** Recipients reported delivered, hard-bounced, or that marked it as spam. */
  delivered: number;
  bounced: number;
  complained: number;
}

/** What send and reply return: the message and the quota after it. */
export interface SendResult extends SentMessage {
  quota: { month_used: number; month_limit: number; day_used: number; day_limit: number };
}

export interface SentMessageDetail extends SentMessage {
  events: { type: 'delivery' | 'bounce' | 'complaint' | 'reject' | 'delay'; subtype: string | null; recipient: string | null; detail: string | null; at: string }[];
}
