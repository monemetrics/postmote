// Proof-of-work for sign-up: find `counter` such that
//   SHA-256(seed[16] || pubkey[32] || counter[u64 big-endian])
// starts with `difficulty` zero bits. About 2^difficulty hashes; 20 bits take about a second.

import { createHash } from 'node:crypto';

export interface Challenge {
  seed: string;
  difficulty: number;
  exp: number;
  scope: string;
  pubkey: string;
  mac: string;
}

function leadingZeroBits(digest: Uint8Array): number {
  let bits = 0;
  for (const byte of digest) {
    if (byte !== 0) return bits + Math.clz32(byte) - 24;
    bits += 8;
  }
  return bits;
}

/** Yields to the event loop every `chunk` hashes so timers and signals keep working. */
export async function solveChallenge(
  challenge: Pick<Challenge, 'seed' | 'pubkey' | 'difficulty'>,
  options: { signal?: AbortSignal; chunk?: number } = {},
): Promise<string> {
  const seed = Buffer.from(challenge.seed, 'base64url');
  const pubkey = Buffer.from(challenge.pubkey, 'base64url');
  if (seed.length !== 16 || pubkey.length !== 32) throw new Error('malformed challenge');
  const input = Buffer.alloc(56);
  seed.copy(input, 0);
  pubkey.copy(input, 16);
  const chunk = options.chunk ?? 1 << 16;
  for (let counter = 0n; ; ) {
    for (let i = 0; i < chunk; i++, counter++) {
      input.writeBigUInt64BE(counter, 48);
      if (leadingZeroBits(createHash('sha256').update(input).digest()) >= challenge.difficulty) return counter.toString();
    }
    options.signal?.throwIfAborted();
    await new Promise((resolve) => setImmediate(resolve));
  }
}
