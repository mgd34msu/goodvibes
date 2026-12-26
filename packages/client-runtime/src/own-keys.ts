/** The person's own passkeys, and the keys other programs reach this computer's GoodVibes with, as both apps show and end them. */
import type { ProgramRpcCall } from './program-models.ts';

export interface Passkey {
  readonly credentialId: string;
  readonly label: string;
  readonly createdAt?: number | undefined;
  readonly revokedAt?: number | undefined;
}

export interface AccessKey {
  readonly id: string;
  /** What it is for. */
  readonly surface: string;
  readonly createdAt: number;
}

export const PASSKEY_WORDS = {
  about: 'With one, a device can only change something here after you have confirmed it with your finger, your face or the PIN of that device.',
} as const;

export const ACCESS_KEY_WORDS = {
  about: 'A program that signs in with one may do everything you can. It is sent as a bearer token.',
  onlyThere: 'You make and see them on the computer GoodVibes runs on.',
  shownOnce: 'Copy it now. It is not shown again.',
  isFor: 'What it is for',
} as const;

export const sinceDay = (at: number): string => `since ${new Date(at).toLocaleDateString([], { dateStyle: 'medium' })}`;

export const aboutRemovingPasskey = ({ label }: Passkey): string => `"${label}" no longer confirms anything here. The browser it was made in may still offer it.`;
export const aboutEndingAccessKey = ({ surface }: AccessKey, isReplaced: boolean): string => `${surface} is signed out at once${isReplaced ? ', until it is given the new key' : ''}.`;

export const passkeysOf = ({ credentials }: { readonly credentials: readonly Passkey[] }): readonly Passkey[] => credentials.filter(({ revokedAt }) => !revokedAt);

export async function readPasskeys(call: ProgramRpcCall): Promise<readonly Passkey[]> {
  return passkeysOf(await call('stepup.credentials.list', {}) as { readonly credentials: readonly Passkey[] });
}

export async function removePasskey(call: ProgramRpcCall, { credentialId, label }: Passkey): Promise<string> {
  await call('stepup.credentials.remove', { credentialId });
  return `The passkey "${label}" is removed.`;
}

export async function readAccessKeys(call: ProgramRpcCall): Promise<readonly AccessKey[]> {
  const { tokens } = await call('pairing.companion.list', {}) as { readonly tokens: readonly AccessKey[] };
  return tokens;
}

/** The key itself is there only now. */
export async function makeAccessKey(call: ProgramRpcCall, isFor: string): Promise<{ readonly key: string; readonly said: string }> {
  const { token } = await call('pairing.companion.mint', { surface: isFor.trim() }) as { readonly token: string };
  return { key: token, said: `The key for ${isFor.trim()} is made.` };
}

export async function replaceAccessKey(call: ProgramRpcCall, { id, surface }: AccessKey): Promise<{ readonly key: string; readonly said: string }> {
  const { token } = await call('pairing.companion.rotate', { id }) as { readonly token: string };
  return { key: token, said: `${surface} has a new key. The old one no longer works.` };
}

export async function endAccessKey(call: ProgramRpcCall, { id, surface }: AccessKey): Promise<string> {
  await call('pairing.companion.revoke', { id });
  return `The key for ${surface} no longer works.`;
}
