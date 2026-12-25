/**
 * Up to 4.4 a program could have more accounts than one. What GoodVibes kept for the others goes, and
 * what they used stays in the usage history. The folders with their sign-ins belong to the programs and
 * are left as they are.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DRIVER_IDS, HOME_FIELD, type DriverId } from '@goodvibes/contracts';
import type { RecordingProgram } from '@goodvibes/contracts/usage';
import { antigravityProfilePaths } from '@goodvibes/driver-antigravity';
import { accountEnv, expandHome, resolveIsolatedHarnessProfileDir } from '@goodvibes/driver-core';
import { MuseAgentDriver } from '@goodvibes/driver-muse';
import { OpenCodeAgentDriver } from '@goodvibes/driver-opencode';
import type { DaemonContext } from './daemon-context.ts';
import { claudeFolders } from './named-accounts.ts';
import { accountSecretNames, type StoredAccount } from './program-accounts.ts';
import type { ProgramRecords } from './usage-history.ts';

interface FormerAccount {
  /** As it is stored: `driverId` is missing for a program this version does not know. */
  readonly program: string;
  readonly driverId: DriverId | undefined;
  readonly acpAgentId: string;
  readonly id: string;
  readonly stored: StoredAccount;
}

const read = (account: string): StoredAccount => {
  try {
    return JSON.parse(account) as StoredAccount;
  } catch {
    // What it had is not known any more.
    return {};
  }
};

function formerAccounts({ db }: Pick<DaemonContext['sink'], 'db'>): readonly FormerAccount[] {
  return db
    .query<{ driver_id: string; acp_agent_id: string; account_id: string; account_json: string }, []>(
      'SELECT driver_id, acp_agent_id, account_id, account_json FROM daemon_former_accounts',
    )
    .all()
    .map(({ driver_id, acp_agent_id: acpAgentId, account_id: id, account_json }) => ({
      program: driver_id, driverId: DRIVER_IDS.find((known) => known === driver_id), acpAgentId, id, stored: read(account_json),
    }));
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

/** The account that a setting named up to 4.3 is still in use: only its secrets are stored under the name it had. */
const isInUse = ({ id, stored }: FormerAccount): boolean => stored.profile === id;

const secretNames = ({ driverId, acpAgentId, stored }: FormerAccount, id?: string): readonly string[] =>
  driverId ? accountSecretNames({ driverId, acpAgentId }, stored, id).map((name) => `drivers.account.${name}`) : [];

/** Answers with the secrets of an account that has another name now. Call before the accounts are read. */
export function answerWithSecretsOfRenamed({ secrets, sink }: Pick<DaemonContext, 'secrets' | 'sink'>): void {
  for (const account of formerAccounts(sink).filter(isInUse)) {
    const former = secretNames(account, account.id);
    for (const [at, name] of secretNames(account).entries()) {
      // One that was set since counts. The store may be locked now, and open at the next start.
      if (!secrets.has(name) && secrets.has(former[at]!)) secrets.answerWith(name, former[at]!);
    }
  }
}

/** Puts the secrets where they belong. `false` when one can't be read now. */
function moveSecrets(account: FormerAccount, { secrets, sink }: Pick<DaemonContext, 'secrets' | 'sink'>): boolean {
  const row = sink.db
    .query<{ account_json: string }, [string, string]>('SELECT account_json FROM daemon_program_accounts WHERE driver_id = ? AND acp_agent_id = ?')
    .get(account.program, account.acpAgentId);
  const listed = new Set(row ? secretNames({ ...account, stored: read(row.account_json) }) : []);
  const values = secretNames(account).filter((name) => listed.has(name)).map((name) => [name, secrets.get(name)] as const);
  if (values.some(([, value]) => !value)) return false;
  for (const [name, value] of values) secrets.set(name, value!, 'daemon-needed');
  return true;
}

/** Call when the version before can't come back any more: it needs them all. Stopped in the middle, it does the rest after the next start. */
export async function letGoOfFormerAccounts(
  { dataDir, drivers, secrets, sink, usageHistory }: Pick<DaemonContext, 'dataDir' | 'drivers' | 'secrets' | 'sink' | 'usageHistory'>,
): Promise<void> {
  for (const account of formerAccounts(sink)) {
    const { program, driverId, acpAgentId, id } = account;
    if (isInUse(account) && !moveSecrets(account, { secrets, sink })) continue;
    for (const name of secretNames(account, id)) secrets.delete(name);
    if (driverId && !isInUse(account)) {
      if (driverId === 'acp') drivers.get('acp')?.forgetAccount?.({ acpAgentId: `${acpAgentId}.${id}` });
      const records = recordsOf(account, dataDir);
      if (records) await usageHistory.readLast(records);
      if (sink.isClosed()) return;
    }
    sink.db.query('DELETE FROM daemon_former_accounts WHERE driver_id = ? AND acp_agent_id = ? AND account_id = ?')
      .run(program, acpAgentId, id);
  }
}
