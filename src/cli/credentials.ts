// Where the CLI keeps the agent key: one file per API host, readable only by the user.
//   $POSTMOTE_HOME, else $XDG_CONFIG_HOME/postmote, else ~/.config/postmote
// The key *is* the account: there is no password and, for a sandbox, no recovery.
//
// Before the rename the CLI was called botmail: its BOTMAIL_* variables still work, and a key
// saved under ~/.config/botmail (or for the old host botbox.42069.gg) is moved here on first use.

import { mkdir, open, readFile, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { exportKey, generateKey, importKey, type AgentKey, type Ed25519Jwk } from '../index.ts';

export interface Env {
  [name: string]: string | undefined;
}

interface KeyFile {
  api: string;
  pubkey: string;
  key: Ed25519Jwk;
  created_at: string;
}

/** POSTMOTE_<name>, or the pre-rename BOTMAIL_<name>. */
export function setting(env: Env, name: 'HOME' | 'KEY' | 'KEY_FILE' | 'API_URL'): string | undefined {
  return env[`POSTMOTE_${name}`] || env[`BOTMAIL_${name}`] || undefined;
}

const configBase = (env: Env) => env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config');

export function configDir(env: Env): string {
  return setting(env, 'HOME') ?? join(configBase(env), 'postmote');
}

const fileName = (host: string) => `${host.replace(/[^a-z0-9.-]/gi, '_')}.json`;

export function keyFilePath(env: Env, api: string): string {
  return setting(env, 'KEY_FILE') ?? join(configDir(env), fileName(new URL(api).host));
}

/** Where a key for `api` may have been saved before the rename, most likely first. */
function legacyPaths(env: Env, api: string): string[] {
  if (setting(env, 'KEY_FILE')) return [];
  const host = new URL(api).host;
  const dirs = [configDir(env)];
  if (!setting(env, 'HOME')) dirs.push(join(configBase(env), 'botmail'));
  const names = host === 'postmote.com' ? [fileName(host), fileName('botbox.42069.gg')] : [fileName(host)];
  return dirs.flatMap((dir) => names.map((name) => join(dir, name))).filter((path) => path !== keyFilePath(env, api));
}

export interface LoadedKey {
  key: AgentKey;
  /** null when the key came from POSTMOTE_KEY */
  path: string | null;
}

const readText = (file: string) => readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) => {
  if (err.code === 'ENOENT') return null;
  throw err;
});

/** The saved key, or null when there is none yet. */
export async function loadKey(env: Env, api: string): Promise<LoadedKey | null> {
  const inline = setting(env, 'KEY');
  if (inline) return { key: importKey(inline), path: null };
  const path = keyFilePath(env, api);
  let text = await readText(path);
  for (const legacy of text === null ? legacyPaths(env, api) : []) {
    if ((text = await readText(legacy)) === null) continue;
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await rename(legacy, path);
    break;
  }
  if (text === null) return null;
  const file = JSON.parse(text) as KeyFile;
  return { key: importKey(file.key), path };
}

/**
 * A new key, saved before it is used: an account must never exist whose key was lost. If
 * another process saved one first, that one wins. `replace` moves an existing file aside.
 */
export async function createKey(env: Env, api: string, options: { replace?: boolean } = {}): Promise<LoadedKey & { created: boolean }> {
  if (setting(env, 'KEY')) throw new Error('POSTMOTE_KEY is set; unset it to create a new key');
  const path = keyFilePath(env, api);
  if (!setting(env, 'KEY_FILE')) await mkdir(configDir(env), { recursive: true, mode: 0o700 });
  if (options.replace) {
    await rename(path, `${path}.${new Date().toISOString().replace(/[:.]/g, '-')}.old`).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
    });
  }
  const key = generateKey();
  const file: KeyFile = { api, pubkey: key.pubkey, key: exportKey(key), created_at: new Date().toISOString() };
  try {
    const handle = await open(path, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(file, null, 2)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    const existing = await loadKey(env, api);
    if (!existing) throw err;
    return { ...existing, created: false };
  }
  return { key, path, created: true };
}
