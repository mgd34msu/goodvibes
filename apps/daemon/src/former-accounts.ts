/**
 * Up to 4.4 a program could have more accounts than one. What GoodVibes kept for the others goes, and
 * what they used stays in the usage history. The folders with their sign-ins belong to the programs and
 * are left as they are.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DRIVER_IDS, HOME_FIELD, type DriverId } from '@goodvibes/contracts';
import type { RecordingProgram } from '@goodvibes/contracts/usage';
import { antigravityProfilePaths } from '@goodvibes/driver-antigravity';
import { accountEnv, expandHome, resolveIsolatedHarnessProfileDir } from '@goodvibes/driver-core';
import { MuseAgentDriver } from '@goodvibes/driver-muse';
import { OpenCodeAgentDriver } from '@goodvibes/driver-opencode';
import type { DaemonContext } from './daemon-context.ts';
import { accountSecretNames, type StoredAccount } from './program-accounts.ts';
import type { ProgramRecords } from './usage-history.ts';

interface FormerAccount {
  readonly driverId: DriverId;
  readonly acpAgentId: string;
  readonly id: string;
  readonly stored: StoredAccount;
}

/** One with a `profile` is the account the program goes on with. Only its secrets are still under the former name as well. */
interface FormerlyStored extends StoredAccount {
  readonly isTakenOver?: boolean | undefined;
}

function formerAccounts(sink: DaemonContext['sink']) {
  return sink.db
    .query<{ driver_id: string; acp_agent_id: string; account_id: string; account_json: string }, []>(
      'SELECT driver_id, acp_agent_id, account_id, account_json FROM daemon_former_accounts',
    )
    .all()
    .map((row) => {
      const driverId = DRIVER_IDS.find((known) => known === row.driver_id);
      let stored: FormerlyStored = {};
      try {
        stored = JSON.parse(row.account_json) as FormerlyStored;
      } catch {
        // What it had is not known any more.
      }
      return { row, id: row.account_id, stored, program: driverId && { driverId, acpAgentId: row.acp_agent_id } };
    });
}

function digest(id: string, length: number): string {
  return createHash('sha256').update(id).digest('hex').slice(0, length);
}

/** Where a named account of Claude Code was: below GoodVibes' own folders a sandbox could not open it, so it was elsewhere then. */
function claudeFolders(dataDir: string, id: string): readonly string[] {
  return [
    resolveIsolatedHarnessProfileDir('claude', dataDir, digest(id, 32)),
    resolve(dataDir, 'providers', 'claude', digest(id, 32)),
  ];
}

/** The folders in which only this account had records of what it used. */
function recordsOf({ driverId, acpAgentId, id, stored }: FormerAccount, dataDir: string): ProgramRecords | undefined {
  const variables = Object.fromEntries((stored.variables ?? []).map(({ name, value }) => [name, value]));
  const typed = stored.fields?.[HOME_FIELD]?.trim();
  const of = (program: RecordingProgram, folders: readonly (string | undefined)[]): ProgramRecords => ({
    program,
    folders: folders.filter((folder): folder is string => folder !== undefined && existsSync(folder)),
  });
  switch (driverId) {
    case 'codex':
      // The others wrote into the folder of the account that is left.
      return stored.fields?.['share'] === 'off'
        ? of('codex', [typed ? resolve(expandHome(typed)) : resolveIsolatedHarnessProfileDir('codex', dataDir, `${id}-alone`)])
        : undefined;
    case 'claude-code':
      return of('claude-code', typed ? [expandHome(typed)] : claudeFolders(dataDir, id));
    case 'antigravity':
      return of('antigravity', [antigravityProfilePaths(dataDir, id).appDataDir]);
    case 'opencode':
      return of('opencode', [new OpenCodeAgentDriver({ env: accountEnv(process.env, variables) }).recordFolders().account]);
    case 'muse':
      return of('muse', [new MuseAgentDriver({ env: accountEnv(process.env, variables) }).recordFolders().account]);
    case 'acp':
      return acpAgentId === 'claude-code-acp' ? of('claude-code', [variables['CLAUDE_CONFIG_DIR']]) : undefined;
    default:
      return undefined;
  }
}

/** Runs beside the first start after the update. Stopped in the middle, it does the rest at the next one. */
export async function letGoOfFormerAccounts(
  { dataDir, drivers, secrets, sink, usageHistory }: Pick<DaemonContext, 'dataDir' | 'drivers' | 'secrets' | 'sink' | 'usageHistory'>,
): Promise<void> {
  for (const { row, program, id, stored } of formerAccounts(sink)) {
    const isStillUsed = stored.profile !== undefined;
    if (isStillUsed && !stored.isTakenOver) continue;
    if (program) {
      for (const name of accountSecretNames(program, stored, id)) secrets.delete(`drivers.account.${name}`);
      if (program.driverId === 'acp') drivers.get('acp')?.forgetAccount?.({ acpAgentId: `${program.acpAgentId}.${id}` });
      const records = isStillUsed ? undefined : recordsOf({ ...program, id, stored }, dataDir);
      if (records) await usageHistory.readLast(records);
      if (sink.isClosed()) return;
    }
    sink.db.query('DELETE FROM daemon_former_accounts WHERE driver_id = ? AND acp_agent_id = ? AND account_id = ?')
      .run(row.driver_id, row.acp_agent_id, id);
  }
}

/**
 * Up to 4.3 a setting could name the one account that all conversations of a program ran on, and 4.4 made an
 * account of it that more could be set for. The program goes on with it, in its folder. Call before the
 * accounts are read.
 */
export function takeOverNamedAccounts({ dataDir, sink }: Pick<DaemonContext, 'dataDir' | 'sink'>): void {
  const all = sink.getSetting<unknown>('drivers.profiles', undefined);
  for (const driverId of ['claude-code', 'antigravity'] as const) {
    const folderOf = (id: string): string | undefined => (driverId === 'claude-code'
      ? claudeFolders(dataDir, id)
      : [antigravityProfilePaths(dataDir, id).profileDir]).find((folder) => existsSync(folder));
    const named = sink.getSetting<unknown>(`drivers.${driverId}.profileId`, undefined)
      ?? (all && typeof all === 'object' ? (all as Readonly<Record<string, unknown>>)[driverId] : undefined);
    const asked = typeof named === 'string' ? named.trim() : '';
    if (asked && asked !== 'default' && folderOf(asked)) {
      sink.db.query("INSERT OR IGNORE INTO daemon_program_accounts (driver_id, acp_agent_id, account_json) VALUES (?, '', ?)")
        .run(driverId, JSON.stringify({ profile: asked } satisfies StoredAccount));
    }
    sink.deleteSetting(`drivers.${driverId}.profileId`);

    const row = sink.db
      .query<{ account_json: string }, [string]>("SELECT account_json FROM daemon_program_accounts WHERE driver_id = ? AND acp_agent_id = ''")
      .get(driverId);
    let stored: StoredAccount = {};
    try {
      if (row) stored = JSON.parse(row.account_json) as StoredAccount;
    } catch {
      // Said where the accounts are read.
    }
    const { profile, ...others } = stored;
    if (driverId === 'antigravity' || profile === undefined) continue;
    const folder = others.fields?.[HOME_FIELD]?.trim() ? undefined : folderOf(profile);
    const next: StoredAccount = { ...others, ...(folder ? { fields: { ...others.fields, [HOME_FIELD]: folder } } : {}) };
    sink.db.query("UPDATE daemon_program_accounts SET account_json = ? WHERE driver_id = ? AND acp_agent_id = ''").run(JSON.stringify(next), driverId);
  }
  sink.deleteSetting('drivers.profiles');
}

/** Copies them: the version before finds them again if this one does not start. */
export function takeOverSecretsOfNamedAccounts({ secrets, sink }: Pick<DaemonContext, 'secrets' | 'sink'>): void {
  for (const { program, id, stored } of formerAccounts(sink)) {
    if (!program || stored.profile === undefined || stored.isTakenOver) continue;
    const names = accountSecretNames(program, stored);
    // The store may be locked now and open at the next start.
    if (names.length > 0 && secrets.list().length === 0) continue;
    for (const [at, former] of accountSecretNames(program, stored, id).entries()) {
      const value = secrets.get(`drivers.account.${former}`);
      if (value) secrets.set(`drivers.account.${names[at]!}`, value, 'daemon-needed');
    }
    sink.db.query('UPDATE daemon_former_accounts SET account_json = ? WHERE driver_id = ? AND acp_agent_id = ? AND account_id = ?')
      .run(JSON.stringify({ ...stored, isTakenOver: true } satisfies FormerlyStored), program.driverId, program.acpAgentId, id);
  }
}
