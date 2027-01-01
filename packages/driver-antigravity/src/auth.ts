/**
 * The ways to sign in to Antigravity, and the two files that say how a profile is signed in: `agy`'s
 * settings with the method, and GoodVibes' own record of a sign-in that has worked. The sign-in itself
 * stays with `agy`.
 */
import { basename, dirname, join } from 'node:path';
import { ANTIGRAVITY_METHOD_LABELS, type SignInMethod } from '@goodvibes/contracts';
import { readStoredModels, type DriverModelInfo } from '@goodvibes/driver-core';
import { writeWholeIn, type HeldFolder } from '@goodvibes/sandbox';
import { AntigravityError } from './error.ts';
import { inOwnFolder, readFileIn, readOwnFile, removeOwnFile } from './managed-folders.ts';
import type { AntigravityProfilePaths } from './profile.ts';

export const ANTIGRAVITY_AUTH_METHODS = ['oauth-personal', 'oauth-business', 'gemini-api-key', 'agent-platform'] as const;
export type AntigravityAuthMethod = (typeof ANTIGRAVITY_AUTH_METHODS)[number];
export const ANTIGRAVITY_SIGN_IN_METHODS: readonly (SignInMethod & { readonly id: AntigravityAuthMethod })[] = [
  { id: 'oauth-personal', label: ANTIGRAVITY_METHOD_LABELS['oauth-personal'] },
  { id: 'gemini-api-key', label: ANTIGRAVITY_METHOD_LABELS['gemini-api-key'], description: 'The one stored in GoodVibes' },
  { id: 'oauth-business', label: ANTIGRAVITY_METHOD_LABELS['oauth-business'] },
  { id: 'agent-platform', label: ANTIGRAVITY_METHOD_LABELS['agent-platform'] },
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
  env: Readonly<Record<string, string | undefined>>,
): Promise<AntigravityAuthConfig> {
  if (method === 'oauth-personal') return { method };
  const project = env['GOOGLE_CLOUD_PROJECT']?.trim();
  const location = env['GOOGLE_CLOUD_LOCATION']?.trim();
  const place = project && location ? { project, location } : undefined;
  if (method === 'oauth-business') {
    if (place) return { method, ...place };
    throw new AntigravityError('A Google account for work needs a Google Cloud project and its location. In the settings of this account choose that sign-in method and enter both.');
  }
  const name = antigravityKeyName(method);
  const apiKey = name && (await readKey?.(name))?.trim();
  if (method === 'gemini-api-key') {
    if (apiKey) return { method, apiKey };
    throw new AntigravityError('No Gemini API key is stored. Enter one in the settings of this account, or sign in another way.');
  }
  if (apiKey || place) return { method, ...(apiKey ? { apiKey } : {}), ...place };
  throw new AntigravityError('Agent Platform (Google Cloud) needs a key, or a Google Cloud project and its location. In the settings of this account choose that sign-in method and enter them.');
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

type Paths = Pick<AntigravityProfilePaths, 'appDataDir' | 'profileDir'>;

const SETTINGS = 'settings.json';
const STATE = 'account.json';

function parseRecord(content: Buffer | undefined): Record<string, unknown> | undefined {
  if (content === undefined) return undefined;
  try {
    return asRecord(JSON.parse(content.toString('utf8')));
  } catch {
    return undefined;
  }
}

/** Only the user can read it, and nobody ever finds half of it. A link in its place goes, and what it leads to stays. */
function writePrivately(folder: HeldFolder, name: string, content: Buffer): void {
  writeWholeIn(folder, name, content, 0o600);
}

/** The method the profile is set to, with its project. The key is never in there. */
export function readAntigravitySettings({ profileDir, appDataDir }: Paths): AntigravityAuthConfig | undefined {
  const settings = parseRecord(readOwnFile(profileDir, join(appDataDir, SETTINGS)));
  const method = asRecord(settings?.['auth'])?.['type'];
  if (!isAntigravityAuthMethod(method)) return undefined;
  const place = asRecord(settings?.['gcp']);
  return { method, project: text(place?.['project']), location: text(place?.['location']) };
}

/** Tells `agy` how the profile signs in. Whatever else is in its settings stays. */
export function writeAntigravitySettings({ profileDir, appDataDir }: Paths, { method, project, location }: AntigravityAuthConfig): void {
  inOwnFolder(profileDir, appDataDir, (folder) => {
    const { auth, gcp, ...others } = parseRecord(readFileIn(folder, SETTINGS)) ?? {};
    const own = { auth: { type: method }, ...(project && location ? { gcp: { project, location } } : {}) };
    // Mostly it is as it was at the last start, and to write it takes its time.
    if (JSON.stringify({ auth, gcp }) === JSON.stringify(own)) return;
    writePrivately(folder, SETTINGS, Buffer.from(`${JSON.stringify({ ...others, ...own }, null, 2)}\n`));
  });
}

/** The sign-in that has worked in this profile, or nothing. */
export function readAntigravityState({ profileDir }: Pick<Paths, 'profileDir'>): AntigravityState | undefined {
  const stored = parseRecord(readOwnFile(profileDir, join(profileDir, STATE)));
  const method = stored?.['method'];
  if (stored?.['signedIn'] !== true || !isAntigravityAuthMethod(method)) return undefined;
  const defaultModel = text(stored['defaultModel']);
  return { signedIn: true, method, models: readStoredModels(stored['models']), ...(defaultModel ? { defaultModel } : {}) };
}

export function writeAntigravityState({ profileDir }: Pick<Paths, 'profileDir'>, state: AntigravityState): void {
  try {
    inOwnFolder(profileDir, profileDir, (folder) => writePrivately(folder, STATE, Buffer.from(`${JSON.stringify(state)}\n`)));
  } catch (err) {
    console.warn(`[goodvibes] Could not record that Antigravity is signed in: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function removeAntigravityState({ profileDir }: Pick<Paths, 'profileDir'>): void {
  removeOwnFile(profileDir, join(profileDir, STATE));
}

/** Keeps the two files as they are now, and returns what puts them back. */
export function keepAntigravityFiles({ profileDir, appDataDir }: Paths): (options: { readonly withState: boolean }) => void {
  const [settingsFile, stateFile] = [join(appDataDir, SETTINGS), join(profileDir, STATE)];
  const settings = readOwnFile(profileDir, settingsFile);
  const state = readOwnFile(profileDir, stateFile);
  const putBack = (file: string, content: Buffer | undefined): void => {
    try {
      if (content === undefined) removeOwnFile(profileDir, file);
      else inOwnFolder(profileDir, dirname(file), (folder) => writePrivately(folder, basename(file), content));
    } catch (err) {
      console.warn(`[goodvibes] Could not put back ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  return ({ withState }) => {
    putBack(settingsFile, settings);
    putBack(stateFile, withState ? state : undefined);
  };
}
