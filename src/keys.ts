// Agent keys: Ed25519. The public key travels as unpadded base64url of its 32 raw bytes;
// keys are saved as JWK (RFC 8037), which any Ed25519 library can read.

import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from 'node:crypto';

export interface AgentKey {
  privateKey: KeyObject;
  /** base64url of the raw 32-byte public key */
  pubkey: string;
}

export interface Ed25519Jwk {
  kty: 'OKP';
  crv: 'Ed25519';
  x: string;
  d: string;
}

function fromPrivateKey(privateKey: KeyObject): AgentKey {
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('not an Ed25519 private key');
  const jwk = createPublicKey(privateKey).export({ format: 'jwk' });
  return { privateKey, pubkey: jwk.x as string };
}

export function generateKey(): AgentKey {
  return fromPrivateKey(generateKeyPairSync('ed25519').privateKey);
}

export function exportKey(key: AgentKey): Ed25519Jwk {
  const jwk = key.privateKey.export({ format: 'jwk' });
  return { kty: 'OKP', crv: 'Ed25519', x: jwk.x as string, d: jwk.d as string };
}

/** From a JWK (object or JSON text) or a PKCS#8 PEM. */
export function importKey(source: Ed25519Jwk | string): AgentKey {
  if (typeof source === 'string') {
    const text = source.trim();
    if (text.startsWith('-----BEGIN')) return fromPrivateKey(createPrivateKey(text));
    return importKey(JSON.parse(text) as Ed25519Jwk);
  }
  if (source.kty !== 'OKP' || source.crv !== 'Ed25519' || typeof source.d !== 'string') {
    throw new Error('expected an Ed25519 JWK with a private part ("d")');
  }
  // Node derives the public key from "d" and ignores "x", so check that they match: a mismatch
  // means the key was damaged, and it would otherwise sign as some other key with no account.
  const key = fromPrivateKey(createPrivateKey({ format: 'jwk', key: { ...source } }));
  if (typeof source.x === 'string' && source.x !== key.pubkey) {
    throw new Error('this Ed25519 JWK is damaged: its public part ("x") does not match its private part ("d")');
  }
  return key;
}
