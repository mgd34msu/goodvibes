/**
 * The way back from one account for each program to the several that 4.4 had. What was set since for the one is put
 * where 4.4 looks for it: with the account named `default`, or with the one of another name that has become it.
 */
import type { Database, SQLQueryBindings } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { HOME_FIELD } from '@goodvibes/contracts';
import { NOT_TAKEN_OVER_TABLE } from '@goodvibes/secrets';
import { namedAccountOf, settingValue } from './daemon-migrations.ts';
import { PROGRAMS_WITH_NAMED_ACCOUNT } from './legacy-named-accounts.ts';
import type { StoredAccount } from './program-accounts.ts';

const FIRST_ACCOUNT = 'default';
const MODEL = '.model';
const OPTIONS = '.options';
const SERVERS_KEY = 'drivers.mcpServers';

/** Statements are given back at once: SQLite lets go of an attached file only when none is left. */
function rows<T>(db: Database, sql: string, ...values: SQLQueryBindings[]): T[] {
  const statement = db.prepare<T, SQLQueryBindings[]>(sql);
  try {
    return statement.all(...values);
  } finally {
    statement.finalize();
  }
}

function run(db: Database, sql: string, ...values: SQLQueryBindings[]): void {
  const statement = db.prepare<unknown, SQLQueryBindings[]>(sql);
  try {
    statement.run(...values);
  } finally {
    statement.finalize();
  }
}

function parsed(json: string | null | undefined): unknown {
  try {
    return typeof json === 'string' ? JSON.parse(json) : undefined;
  } catch {
    return undefined;
  }
}

const hasNames = (db: Database, schema: string): boolean | undefined => {
  const columns = rows<{ name: string }>(db, `PRAGMA ${schema}.table_info(daemon_program_accounts)`);
  return columns.length > 0 ? columns.some(({ name }) => name === 'account_id') : undefined;
};

/** The settings with one of these keys that are not what the update has made of them. No `value`: it was deleted. */
function changedSettings(db: Database, glob: string): { readonly key: string; readonly value: string | null; readonly at: number }[] {
  return rows(db, `SELECT k.key, n.value_json AS value, COALESCE(n.updated_at, 0) AS at
    FROM (SELECT key FROM base.settings UNION SELECT key FROM newer.settings) AS k
    LEFT JOIN base.settings AS b ON b.key = k.key LEFT JOIN newer.settings AS n ON n.key = k.key
    WHERE k.key GLOB ? AND n.value_json IS NOT b.value_json`, glob);
}

/** The older account with everything that was set, changed or removed between `base` and `newer`. */
function withChanges(older: StoredAccount, base: StoredAccount, newer: StoredAccount, isClaude: boolean): StoredAccount {
  const next: Record<string, unknown> = { ...older };
  const before: Readonly<Record<string, unknown>> = { ...base };
  const after: Readonly<Record<string, unknown>> = { ...newer };
  for (const key of new Set([...Object.keys(base), ...Object.keys(newer)])) {
    if (key === 'profile' || isDeepStrictEqual(before[key], after[key])) continue;
    if (key !== 'fields' && key !== 'storedFields' && key !== 'projects') {
      next[key] = after[key];
      continue;
    }
    const was: Readonly<Record<string, unknown>> = base[key] ?? {};
    const is: Readonly<Record<string, unknown>> = newer[key] ?? {};
    const entries: Record<string, unknown> = { ...older[key] };
    for (const id of new Set([...Object.keys(was), ...Object.keys(is)])) {
      if (is[id] === undefined) delete entries[id];
      else if (!isDeepStrictEqual(was[id], is[id])) entries[id] = is[id];
    }
    next[key] = entries;
  }
  // The folder of a named account was written down by the update. Without it the program has its usual one since.
  if (isClaude && base.fields?.[HOME_FIELD] && !newer.fields?.[HOME_FIELD] && !older.fields?.[HOME_FIELD]) {
    next['fields'] = { ...next['fields'] as StoredAccount['fields'], [HOME_FIELD]: '~/.claude' };
  }
  return next;
}

type ServerOfAccount = { readonly driverId?: unknown; readonly profileId?: unknown };
const serversIn = (value: unknown): readonly ServerOfAccount[] =>
  (Array.isArray(value) ? value.filter((server): server is ServerOfAccount => Boolean(server) && typeof server === 'object') : []);

/**
 * `main` is the database from before the update, `base` the same with the updates, `newer` the one that is left. Call
 * before what was done since is put into `main`, and what this returns afterwards.
 */
export function giveAccountsBack(db: Database): () => void {
  if (hasNames(db, 'main') !== true || hasNames(db, 'newer') !== false || hasNames(db, 'base') !== false) return () => {};
  const names = new Map(PROGRAMS_WITH_NAMED_ACCOUNT.flatMap((driverId) => {
    const named = namedAccountOf(db, driverId);
    return named ? [[driverId as string, named.id] as const] : [];
  }));
  const modelsBefore = [...names.keys()].map((driverId) => {
    const key = `drivers.${driverId}${MODEL}`;
    return { key, row: rows<{ value_json: string; updated_at: number }>(db, 'SELECT value_json, updated_at FROM main.settings WHERE key = ?', key)[0] };
  });
  const serversBefore = serversIn(settingValue(db, SERVERS_KEY));

  const put = (key: string, value: string, at: number): void =>
    run(db, 'INSERT OR REPLACE INTO main.settings (key, value_json, updated_at) VALUES (?, ?, ?)', key, value, at);
  const remove = (key: string): void => run(db, 'DELETE FROM main.settings WHERE key = ?', key);
  const move = (glob: string, nameOf: (key: string) => string): void => {
    for (const { key, value, at } of changedSettings(db, glob)) {
      if (value === null) remove(nameOf(key));
      else put(nameOf(key), value, at);
    }
  };

  return () => {
    move(`drivers.*${OPTIONS}`, (key) => {
      const program = key.slice('drivers.'.length, -OPTIONS.length);
      return `${key}.${names.get(program) ?? FIRST_ACCOUNT}`;
    });
    run(db, `DELETE FROM main.settings WHERE key GLOB 'drivers.*${OPTIONS}'`);

    for (const { key, row } of modelsBefore) {
      const driverId = key.slice('drivers.'.length, -MODEL.length);
      move(key, () => `${key}.${names.get(driverId)!}`);
      if (row) put(key, row.value_json, row.updated_at);
      else remove(key);
    }

    const [servers] = changedSettings(db, SERVERS_KEY);
    if (servers) {
      const nameOf = ({ driverId }: ServerOfAccount): string | undefined => names.get(String(driverId));
      const ofOthers = serversBefore.filter((server) => (server.profileId ?? undefined) !== nameOf(server));
      const ofThisOne = serversIn(parsed(servers.value)).map((server) => {
        const profileId = nameOf(server);
        return { ...server, ...(profileId === undefined ? {} : { profileId }) };
      });
      put(SERVERS_KEY, JSON.stringify([...ofOthers, ...ofThisOne]), servers.at || Date.now());
    }

    for (const [driverId, id] of names) {
      run(db, `UPDATE main.sessions AS t SET account_id = ? WHERE driver_id = ? AND account_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM base.sessions AS b WHERE b.id = t.id)`, id, driverId);
    }

    const changed = rows<{ driver_id: string; acp_agent_id: string; before: string | null; now: string | null }>(db, `
      SELECT k.driver_id, k.acp_agent_id, b.account_json AS before, n.account_json AS now
      FROM (SELECT driver_id, acp_agent_id FROM base.daemon_program_accounts UNION SELECT driver_id, acp_agent_id FROM newer.daemon_program_accounts) AS k
      LEFT JOIN base.daemon_program_accounts AS b ON b.driver_id = k.driver_id AND b.acp_agent_id = k.acp_agent_id
      LEFT JOIN newer.daemon_program_accounts AS n ON n.driver_id = k.driver_id AND n.acp_agent_id = k.acp_agent_id
      WHERE n.account_json IS NOT b.account_json`);
    for (const { driver_id: driverId, acp_agent_id: acpAgentId, before, now } of changed) {
      // Nobody can read it. The whole row stays in the newer database.
      if (now !== null && parsed(now) === undefined) continue;
      run(db, `DELETE FROM newer.${NOT_TAKEN_OVER_TABLE} WHERE table_name = 'daemon_program_accounts' AND key = json_array(?, ?)`, driverId, acpAgentId);
      const name = acpAgentId === '' ? names.get(driverId) : undefined;
      const at = [driverId, acpAgentId, name ?? FIRST_ACCOUNT] as const;
      if (now === null && name === undefined) {
        run(db, 'DELETE FROM main.daemon_program_accounts WHERE driver_id = ? AND acp_agent_id = ? AND account_id = ?', ...at);
        continue;
      }
      const [older] = rows<{ account_json: string }>(
        db, 'SELECT account_json FROM main.daemon_program_accounts WHERE driver_id = ? AND acp_agent_id = ? AND account_id = ?', ...at,
      );
      const [was, is] = [before, now ?? '{}'].map((json) => (parsed(json) ?? {}) as StoredAccount);
      const next = withChanges((parsed(older?.account_json) ?? {}) as StoredAccount, was!, is!, driverId === 'claude-code');
      run(db, `INSERT INTO main.daemon_program_accounts (driver_id, acp_agent_id, account_id, account_json, created_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (driver_id, acp_agent_id, account_id) DO UPDATE SET account_json = excluded.account_json`, ...at, JSON.stringify(next), Date.now());
    }
  };
}
