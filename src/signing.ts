// Request signing: HTTP Message Signatures (RFC 9421) with Ed25519, in the profile the API
// accepts: covered components "@method" "@target-uri", plus "content-digest" when there is a
// body; parameters created, nonce, keyid = "ed25519:<base64url public key>".

import { createHash, randomBytes, sign } from 'node:crypto';
import type { AgentKey } from './keys.ts';

export interface SignInput {
  method: string;
  /** absolute URL, exactly as it is sent */
  url: string;
  body?: Uint8Array | null;
  key: AgentKey;
  /** unix seconds; default now */
  created?: number;
  nonce?: string;
}

export function contentDigest(body: Uint8Array): string {
  return `sha-256=:${createHash('sha256').update(body).digest('base64')}:`;
}

const quote = (s: string) => `"${s.replace(/[\\"]/g, (c) => `\\${c}`)}"`;

/** Headers to add to the request. */
export function signRequest({ method, url, body = null, key, created, nonce }: SignInput): Record<string, string> {
  const headers: Record<string, string> = {};
  const components: [string, string][] = [
    ['@method', method.toUpperCase()],
    ['@target-uri', new URL(url).href],
  ];
  if (body && body.length > 0) {
    headers['content-digest'] = contentDigest(body);
    components.push(['content-digest', headers['content-digest']]);
  }
  const params =
    `(${components.map(([name]) => quote(name)).join(' ')})` +
    `;created=${created ?? Math.floor(Date.now() / 1000)}` +
    `;nonce=${quote(nonce ?? randomBytes(16).toString('base64url'))}` +
    `;keyid=${quote(`ed25519:${key.pubkey}`)}`;
  const base = [...components.map(([name, value]) => `"${name}": ${value}`), `"@signature-params": ${params}`].join('\n');
  headers['signature-input'] = `sig1=${params}`;
  headers.signature = `sig1=:${sign(null, Buffer.from(base, 'utf8'), key.privateKey).toString('base64')}:`;
  return headers;
}
