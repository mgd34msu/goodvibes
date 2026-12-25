import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { HOME_FIELD } from '@goodvibes/contracts';
import { resolveIsolatedHarnessProfileDir } from '@goodvibes/driver-core';
import type { StoredAccount } from './program-accounts.ts';

export function digest(id: string, length: number): string {
  return createHash('sha256').update(id).digest('hex').slice(0, length);
}

/** Where a named account of Claude Code was: below GoodVibes' own folders a sandbox could not open it, so it was elsewhere then. */
export function claudeFolders(dataDir: string, id: string): readonly string[] {
  return [
    resolveIsolatedHarnessProfileDir('claude', dataDir, digest(id, 32)),
    resolve(dataDir, 'providers', 'claude', digest(id, 32)),
  ];
}

/**
 * Up to 4.2 a setting could name the one account that all conversations of a program ran on. Claude Code
 * goes on in its folder.
 */
export function takeOverNamedAccount(db: Database): void {
  const settingOf = (key: string): unknown => {
    const row = db.query<{ value_json: string }, [string]>('SELECT value_json FROM settings WHERE key = ?').get(key);
    try {
      return row ? JSON.parse(row.value_json) : undefined;
    } catch {
      return undefined;
    }
  };
  const all = settingOf('drivers.profiles');
  const named = settingOf('drivers.claude-code.profileId')
    ?? (all && typeof all === 'object' ? (all as Readonly<Record<string, unknown>>)['claude-code'] : undefined);
  const id = typeof named === 'string' ? named.trim() : '';
  const dataDir = db.filename === ':memory:' ? undefined : dirname(db.filename);
  const folder = dataDir && id && id !== 'default' ? claudeFolders(dataDir, id).find((known) => existsSync(known)) : undefined;
  if (folder) {
    db.query("INSERT OR IGNORE INTO daemon_program_accounts (driver_id, acp_agent_id, account_json) VALUES ('claude-code', '', ?)")
      .run(JSON.stringify({ fields: { [HOME_FIELD]: folder } } satisfies StoredAccount));
  }
  db.exec("DELETE FROM settings WHERE key IN ('drivers.claude-code.profileId', 'drivers.antigravity.profileId', 'drivers.profiles')");
}
