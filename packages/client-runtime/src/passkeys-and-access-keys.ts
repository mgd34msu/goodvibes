/** The person's own passkeys, and the keys other programs reach this computer's GoodVibes with, as both apps show and end them. */
import { DATE_LANGUAGE } from '@goodvibes/contracts/date-language';
import type { ProgramRpcCall } from './program-models.ts';
import type { PairedDevice } from './remote-access.ts';

export interface Passkey {
  readonly credentialId: string;
  readonly label: string;
  /** The paired device, or the program with a key of its own, that it was made on. It only counts there. */
  readonly deviceId?: string | undefined;
  readonly createdAt?: number | undefined;
  readonly revokedAt?: number | undefined;
}

export interface PasskeyList {
  readonly credentials: readonly Passkey[];
  /** Whether there is one that counts for every device, also when this app gets only its own. A computer with an older GoodVibes doesn't say it. */
  readonly hasOwnerPasskey?: boolean | undefined;
}

export interface AccessKey {
  readonly id: string;
  /** What it is for. */
  readonly surface: string;
  readonly createdAt: number;
}

export const PASSKEY_WORDS = {
  about: 'With one, you confirm with your finger, your face or the PIN of a device what is changed here from it. It is only asked for once you have chosen when.',
  letMake: 'Let it make a passkey',
  needsOne: 'Make a passkey first, then choose when it is asked for.',
  needsOneThere: 'First make a passkey on the computer GoodVibes runs on, then choose when it is asked for. One made on a paired device only confirms what is changed from that device.',
} as const;

export const ACCESS_KEY_WORDS = {
  about: 'A program that signs in with one may do everything you can. It is sent as a bearer token.',
  onlyThere: 'You make and see them on the computer GoodVibes runs on.',
  shownOnce: 'Copy it now. It is not shown again.',
  isFor: 'What it is for',
  ended: 'This key no longer works.',
  shownEnded: 'The key that was shown here no longer works.',
} as const;

export const sinceDay = (at: number): string => `since ${new Date(at).toLocaleDateString(DATE_LANGUAGE, { dateStyle: 'medium' })}`;

export const aboutRemovingPasskey = ({ label }: Passkey): string => `"${label}" no longer confirms anything here. The browser it was made in may still offer it.`;
export const aboutEndingAccessKey = ({ surface }: AccessKey, isReplaced: boolean): string => `${surface} is signed out at once${isReplaced ? ', until it is given the new key' : ''}.`;

export const passkeysOf = ({ credentials }: PasskeyList): readonly Passkey[] => credentials.filter(({ revokedAt }) => !revokedAt);

/** What stands behind its name. */
export const passkeyLine = ({ createdAt, deviceId }: Passkey): string =>
  [...(createdAt === undefined ? [] : [sinceDay(createdAt)]), ...(deviceId === undefined ? [] : ['made on a paired device'])].join(', ');

export async function readPasskeys(call: ProgramRpcCall): Promise<readonly Passkey[]> {
  return passkeysOf(await call('stepup.credentials.list', {}) as PasskeyList);
}

/** A paired device can make one only once it is let, or within half an hour after it was paired by the owner. */
export async function letMakePasskey(call: ProgramRpcCall, { id, name, scopes }: Pick<PairedDevice, 'id' | 'name' | 'scopes'>): Promise<string> {
  await call('stepup.registration.offer', { deviceId: id });
  // One without full rights has no page for the other devices
  return `"${name}" can make a passkey within the next half hour. Open GoodVibes on it, and there Places, ${scopes.includes('admin') ? 'Remote Access' : 'Phone'}.`;
}

/** `wasThere` is false when it was removed already, in another window. */
export async function removePasskey(call: ProgramRpcCall, { credentialId, label }: Passkey): Promise<{ readonly said: string; readonly wasThere: boolean }> {
  const { removed } = await call('stepup.credentials.remove', { credentialId }) as { readonly removed: boolean };
  return { said: `The passkey "${label}" is removed.`, wasThere: removed };
}

export async function readAccessKeys(call: ProgramRpcCall): Promise<readonly AccessKey[]> {
  const { tokens } = await call('pairing.companion.list', {}) as { readonly tokens: readonly AccessKey[] };
  return tokens;
}

/** One that was just made: as it stands in the list, and its text, which is there only now. */
export interface MadeAccessKey {
  readonly key: AccessKey;
  readonly text: string;
}

interface MadeAnswer {
  readonly record: AccessKey;
  readonly token: string;
}

export async function makeAccessKey(call: ProgramRpcCall, isFor: string): Promise<{ readonly made: MadeAccessKey; readonly said: string }> {
  const { record, token } = await call('pairing.companion.mint', { surface: isFor.trim() }) as MadeAnswer;
  return { made: { key: record, text: token }, said: `The key for ${record.surface} is made.` };
}

export async function replaceAccessKey(call: ProgramRpcCall, { id, surface }: AccessKey): Promise<{ readonly made: MadeAccessKey; readonly said: string }> {
  const { record, token } = await call('pairing.companion.rotate', { id }) as MadeAnswer;
  return { made: { key: record, text: token }, said: `${surface} has a new key. The old one no longer works.` };
}

/** `wasThere` is false when it was ended already, in another window. */
export async function endAccessKey(call: ProgramRpcCall, { id, surface }: AccessKey): Promise<{ readonly said: string; readonly wasThere: boolean }> {
  const { revoked } = await call('pairing.companion.revoke', { id }) as { readonly revoked: boolean };
  return { said: `The key for ${surface} no longer works.`, wasThere: revoked };
}

export const withoutAccessKey = (keys: readonly AccessKey[], { id }: AccessKey): readonly AccessKey[] => keys.filter((key) => key.id !== id);

/** The list after a key was made, the newest first, without the one it takes the place of. */
export const withAccessKey = (keys: readonly AccessKey[], made: AccessKey, replaced = made): readonly AccessKey[] =>
  [made, ...withoutAccessKey(withoutAccessKey(keys, made), replaced)];
