/**
 * The ways to sign in to Antigravity, and the two files that say how a profile is signed in: `agy`'s
 * settings with the method, and GoodVibes' own record of a sign-in that has worked. The sign-in itself
 * stays with `agy`.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SignInMethod } from '@goodvibes/contracts';
import { readStoredModels, type DriverModelInfo } from '@goodvibes/driver-core';
import { AntigravityError } from './error.ts';
import type { AntigravityProfilePaths } from './profile.ts';

export const ANTIGRAVITY_AUTH_METHODS = ['oauth-personal', 'oauth-business', 'gemini-api-key', 'agent-platform'] as const;
export type AntigravityAuthMethod = (typeof ANTIGRAVITY_AUTH_METHODS)[number];
export const ANTIGRAVITY_SIGN_IN_METHODS: readonly (SignInMethod & { readonly id: AntigravityAuthMethod })[] = [
  { id: 'oauth-personal', label: 'Google account' },
  { id: 'gemini-api-key', label: 'Gemini API key', description: 'The one stored in GoodVibes' },
  { id: 'oauth-business', label: 'Gemini Enterprise' },
  { id: 'agent-platform', label: 'Agent Platform' },
];

export type AntigravityKeyName = 'GEMINI_API_KEY' | 'GOOGLE_API_KEY';
/** Reads a key the user has stored in GoodVibes. */
export type AntigravityKeyReader = (name: AntigravityKeyName) => Promise<string | undefined>;

export interface AntigravityAuthConfig {
  readonly method: AntigravityAuthMethod;
  readonly apiKey?: string | undefined;
  readonly project?: string | undefined;
  readonly location?: string | undefined;
}

/** What an account offers. */
export interface AntigravityAccount {
  readonly models: readonly DriverModelInfo[];
  /** The model a new conversation of this account is on while nobody has chosen one. */
  readonly defaultModel?: string | undefined;
}

export interface AntigravityState extends AntigravityAccount {
  readonly signedIn: true;
  readonly method: AntigravityAuthMethod;
}

export const ANTIGRAVITY_SIGN_IN_FIRST = 'Antigravity is not signed in. Sign in under Providers.';

export function isAntigravityAuthMethod(value: unknown): value is AntigravityAuthMethod {
  return ANTIGRAVITY_AUTH_METHODS.some((method) => method === value);
}

/** Whether a person signs in with their Google account. */
export function usesGoogleAccount(method: AntigravityAuthMethod): boolean {
  return method === 'oauth-personal' || method === 'oauth-business';
}

/** The name `agy` reads a method's key from. */
export function antigravityKeyName(method: AntigravityAuthMethod): AntigravityKeyName | undefined {
  if (method === 'gemini-api-key') return 'GEMINI_API_KEY';
  return method === 'agent-platform' ? 'GOOGLE_API_KEY' : undefined;
}

/** What a method needs, from the stored keys and the environment. Throws with what is missing. */
export async function resolveAntigravityAuth(
  method: AntigravityAuthMethod,
  readKey: AntigravityKeyReader | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<AntigravityAuthConfig> {
  if (method === 'oauth-personal') return { method };
  const project = env['GOOGLE_CLOUD_PROJECT']?.trim();
  const location = env['GOOGLE_CLOUD_LOCATION']?.trim();
  const place = project && location ? { project, location } : undefined;
  if (method === 'oauth-business') {
    if (place) return { method, ...place };
    throw new AntigravityError('A business account needs a Google Cloud project. Set GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION in the environment GoodVibes starts in, then start it again.');
  }
  const name = antigravityKeyName(method);
  const apiKey = name && (await readKey?.(name))?.trim();
  if (method === 'gemini-api-key') {
    if (apiKey) return { method, apiKey };
    throw new AntigravityError('No Gemini API key is stored. Add GEMINI_API_KEY under Providers, or sign in another way.');
  }
  if (apiKey || place) return { method, ...(apiKey ? { apiKey } : {}), ...place };
  throw new AntigravityError('Google\'s agent platform needs a key or a project. Add GOOGLE_API_KEY under Providers, or set GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION in the environment GoodVibes starts in.');
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function readIfPresent(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

function readRecord(path: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return undefined;
  }
}

/** Only the user can read it, and nobody ever finds half of it. */
function writePrivately(path: string, content: string): void {
  const fresh = `${path}.${randomUUID()}`;
  try {
    writeFileSync(fresh, content, { mode: 0o600 });
    renameSync(fresh, path);
  } catch (err) {
    rmSync(fresh, { force: true });
    throw err;
  }
}

function settingsFile(paths: Pick<AntigravityProfilePaths, 'appDataDir'>): string {
  return join(paths.appDataDir, 'settings.json');
}

function stateFile(paths: Pick<AntigravityProfilePaths, 'profileDir'>): string {
  return join(paths.profileDir, 'account.json');
}

/** The method the profile is set to, with its project. The key is never in there. */
export function readAntigravitySettings(paths: Pick<AntigravityProfilePaths, 'appDataDir'>): AntigravityAuthConfig | undefined {
  const settings = readRecord(settingsFile(paths));
  const method = asRecord(settings?.['auth'])?.['type'];
  if (!isAntigravityAuthMethod(method)) return undefined;
  const place = asRecord(settings?.['gcp']);
  return { method, project: text(place?.['project']), location: text(place?.['location']) };
}

/** Tells `agy` how the profile signs in. Whatever else is in its settings stays. */
export function writeAntigravitySettings(paths: Pick<AntigravityProfilePaths, 'appDataDir'>, auth: AntigravityAuthConfig): void {
  const { auth: _auth, gcp: _gcp, ...others } = readRecord(settingsFile(paths)) ?? {};
  const { method, project, location } = auth;
  writePrivately(settingsFile(paths), `${JSON.stringify({
    ...others,
    auth: { type: method },
    ...(project && location ? { gcp: { project, location } } : {}),
  }, null, 2)}\n`);
}

/** The sign-in that has worked in this profile, or nothing. */
export function readAntigravityState(paths: Pick<AntigravityProfilePaths, 'profileDir'>): AntigravityState | undefined {
  const stored = readRecord(stateFile(paths));
  const method = stored?.['method'];
  if (stored?.['signedIn'] !== true || !isAntigravityAuthMethod(method)) return undefined;
  const defaultModel = text(stored['defaultModel']);
  return { signedIn: true, method, models: readStoredModels(stored['models']), ...(defaultModel ? { defaultModel } : {}) };
}

export function writeAntigravityState(paths: Pick<AntigravityProfilePaths, 'profileDir'>, state: AntigravityState): void {
  try {
    writePrivately(stateFile(paths), `${JSON.stringify(state)}\n`);
  } catch (err) {
    console.warn(`[goodvibes] Could not record that Antigravity is signed in: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function removeAntigravityState(paths: Pick<AntigravityProfilePaths, 'profileDir'>): void {
  rmSync(stateFile(paths), { force: true });
}

/** Keeps the two files as they are now, and returns what puts them back. */
export function keepAntigravityFiles(paths: Pick<AntigravityProfilePaths, 'appDataDir' | 'profileDir'>): (options: { readonly withState: boolean }) => void {
  const settings = readIfPresent(settingsFile(paths));
  const state = readIfPresent(stateFile(paths));
  const putBack = (path: string, content: string | undefined): void => {
    try {
      if (content === undefined) rmSync(path, { force: true });
      else writePrivately(path, content);
    } catch (err) {
      console.warn(`[goodvibes] Could not put back ${path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  return ({ withState }) => {
    putBack(settingsFile(paths), settings);
    putBack(stateFile(paths), withState ? state : undefined);
  };
}
