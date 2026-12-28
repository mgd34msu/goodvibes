import { hostname } from 'node:os';
import { saveTypedHost, takeBackPairing, type HostStore, type TypedHost } from '@goodvibes/client-runtime/hosts';
import {
  loadSavedHostProfiles,
  removeSavedHostProfile,
  upsertSavedHostProfile,
  validateSavedHostProfile,
  type SavedHostProfile,
} from './cli-hosts.ts';
import { deleteHostKey, openVault, readHostKey, storeHostKey } from './host-keys.ts';

const storeIn = (dataDir: string): HostStore<SavedHostProfile> => {
  const save = (host: Omit<SavedHostProfile, 'updatedAt'>): SavedHostProfile => {
    const clean = validateSavedHostProfile(host);
    upsertSavedHostProfile(dataDir, clean);
    return clean;
  };
  return {
    deviceName: `Terminal on ${hostname()}`,
    list: async () => loadSavedHostProfiles(dataDir),
    readKey: (host) => readHostKey(dataDir, host),
    save: async (host, before) => save({
      ...host,
      ...(before?.tokenRef ? { tokenRef: before.tokenRef } : {}),
      ...(before?.url === host.url ? { serviceId: before.serviceId } : {}),
    }),
    openKeys: async () => {
      const secrets = await openVault(dataDir);
      return async (host, key) => save({ ...host, tokenRef: storeHostKey(secrets, host, key) });
    },
  };
};

/** Saves a host in the terminal's list, and pairs this computer with it when there is a code. */
export const saveHostHere = (dataDir: string, typed: TypedHost, signal?: AbortSignal): Promise<SavedHostProfile> =>
  saveTypedHost(storeIn(dataDir), typed, signal);

/**
 * Removes a host together with its key. `isForgotten` says whether the other computer could be told to forget this one, if it was paired.
 * @param isInUse The terminal is on it. Taking back the pairing would end that, so `staysPaired` says that it is left.
 */
export async function removeSavedHost(
  dataDir: string, id: string, isInUse = false,
): Promise<{ readonly isForgotten?: Promise<boolean>; readonly staysPaired?: boolean }> {
  const saved = loadSavedHostProfiles(dataDir);
  const host = saved.find((one) => one.id === id);
  if (!host) return {};
  const key = await readHostKey(dataDir, host).catch(() => undefined);
  removeSavedHostProfile(dataDir, id);
  if (saved.some((one) => one !== host && one.tokenRef === host.tokenRef)) return {};
  await deleteHostKey(dataDir, host);
  if (!key?.deviceId) return {};
  return isInUse ? { staysPaired: true } : { isForgotten: takeBackPairing(host, key) };
}
