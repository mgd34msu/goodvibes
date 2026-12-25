/**
 * Up to 4.4 a program could have more accounts than one. What GoodVibes kept for the others goes, and
 * what they used stays in the usage history. The folders with their sign-ins belong to the programs and
 * are left as they are.
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DRIVER_IDS, HOME_FIELD, type DriverId } from '@goodvibes/contracts';
import type { RecordingProgram } from '@goodvibes/contracts/usage';
import { ANTIGRAVITY_APP_DATA_NAME } from '@goodvibes/driver-antigravity';
import { accountEnv, expandHome, resolveIsolatedHarnessProfileDir } from '@goodvibes/driver-core';
import { MuseAgentDriver } from '@goodvibes/driver-muse';
import { OpenCodeAgentDriver } from '@goodvibes/driver-opencode';
import type { DaemonContext } from './daemon-context.ts';
import { claudeFolders, digest } from './named-account.ts';
import { accountSecretNames, type StoredAccount } from './program-accounts.ts';
import type { ProgramRecords } from './usage-history.ts';

interface FormerAccount {
  readonly driverId: DriverId | undefined;
  readonly acpAgentId: string;
  readonly id: string;
  readonly stored: StoredAccount;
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
      return of('antigravity', [
        join(resolveIsolatedHarnessProfileDir('antigravity', dataDir, `p-${digest(id, 16)}`), 'gemini', ANTIGRAVITY_APP_DATA_NAME),
      ]);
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

/** Call when the version before can't come back any more: it needs them all. Stopped in the middle, it does the rest after the next start. */
export async function letGoOfFormerAccounts(
  { dataDir, drivers, secrets, sink, usageHistory }: Pick<DaemonContext, 'dataDir' | 'drivers' | 'secrets' | 'sink' | 'usageHistory'>,
): Promise<void> {
  const rows = sink.db
    .query<{ driver_id: string; acp_agent_id: string; account_id: string; account_json: string }, []>(
      'SELECT driver_id, acp_agent_id, account_id, account_json FROM daemon_former_accounts',
    )
    .all();
  for (const { driver_id, acp_agent_id: acpAgentId, account_id: id, account_json } of rows) {
    let stored: StoredAccount = {};
    try {
      stored = JSON.parse(account_json) as StoredAccount;
    } catch {
      // What it had is not known any more.
    }
    const account = { driverId: DRIVER_IDS.find((known) => known === driver_id), acpAgentId, id, stored };
    const { driverId } = account;
    if (driverId) {
      for (const name of accountSecretNames({ driverId, acpAgentId }, stored, id)) secrets.delete(`drivers.account.${name}`);
      if (driverId === 'acp') drivers.get('acp')?.forgetAccount?.({ acpAgentId: `${acpAgentId}.${id}` });
      const records = recordsOf(account, dataDir);
      if (records) await usageHistory.readLast(records);
      if (sink.isClosed()) return;
    }
    sink.db.query('DELETE FROM daemon_former_accounts WHERE driver_id = ? AND acp_agent_id = ? AND account_id = ?')
      .run(driver_id, acpAgentId, id);
  }
}
