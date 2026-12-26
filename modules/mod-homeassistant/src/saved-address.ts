import type { Database } from 'bun:sqlite';
import { z } from 'zod';

/** Stands among the keys and passwords, so that it is saved in one write with the token that is sent there. */
export const SAVED_ADDRESS = 'homeassistant.address';

const SavedAddress = z.object({ url: z.string(), at: z.number() });

export const addressToSave = (url: string, at: number): string => JSON.stringify({ url, at } satisfies z.infer<typeof SavedAddress>);

function parsed(saved: string): z.infer<typeof SavedAddress> | undefined {
  try {
    return SavedAddress.safeParse(JSON.parse(saved)).data;
  } catch {
    // Entered by hand under the keys and passwords.
    return { url: saved.trim(), at: Number.POSITIVE_INFINITY };
  }
}

function newest(db: Database | undefined, saved: string | undefined): z.infer<typeof SavedAddress> | undefined {
  const hasTable = db?.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mod_homeassistant_config'",
  ).get();
  const row = hasTable
    ? db?.query<{ base_url: string; updated_at: number }, []>('SELECT base_url, updated_at FROM mod_homeassistant_config WHERE id = 1').get()
    : undefined;
  const own = saved === undefined ? undefined : parsed(saved);
  return !row || (own && own.at >= row.updated_at) ? own : { url: row.base_url.trim(), at: row.updated_at };
}

/**
 * The address Home Assistant was set up with. Versions up to 4.4 know only the one in the table, so it is still written
 * there too; the newer of the two counts, whichever version wrote it.
 */
export const savedAddress = (db: Database | undefined, saved: string | undefined): string | undefined => newest(db, saved)?.url || undefined;

/** For the start: what is to stand among the keys once a version up to 4.4 has saved another address in its table. */
export function addressToCarry(db: Database, saved: string | undefined): string | undefined {
  const address = newest(db, saved);
  if (!address?.url || !Number.isFinite(address.at)) return undefined;
  const carried = addressToSave(address.url, address.at);
  return carried === saved ? undefined : carried;
}
