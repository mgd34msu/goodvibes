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
import { claudeFolders } from './legacy-named-accounts.ts';
import { accountSecretNames, type StoredAccount } from './program-accounts.ts';
import type { ProgramRecords } from './usage-history.ts';

interface FormerAccount {
  readonly driverId: DriverId;
  readonly acpAgentId: string;
  readonly id: string;
  readonly stored: StoredAccount;
}

function read(account: string | undefined): StoredAccount {
  try {
    return account === undefined ? {} : (JSON.parse(account) as StoredAccount | null) ?? {};
  } catch {
    // What it had is not known any more.
    return {};
  }
}

function formerAccounts(sink: DaemonContext['sink']) {
  return sink.db
    .query<{ driver_id: string; acp_agent_id: string; account_id: string; account_json: string }, []>(
      'SELECT driver_id, acp_agent_id, account_id, account_json FROM daemon_former_accounts',
    )
    .all()
    .map((row) => {
      const driverId = DRIVER_IDS.find((known) => known === row.driver_id);
      const stored = read(row.account_json);
      return {
        row,
        id: row.account_id,
        stored,
        /** The program goes on with it. Only its secrets are under the former name as well. */
        isStillUsed: stored.profile !== undefined,
        program: driverId && { driverId, acpAgentId: row.acp_agent_id },
      };
    });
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

/**
 * Copies the secrets of an account that has another name now; the version before finds them where it left them.
 * Call before the accounts are read. The newer value counts: it may have been set here, or in the version before
 * when that came back in between.
 */
export function takeOverSecretsOfNamedAccounts({ secrets, sink }: Pick<DaemonContext, 'secrets' | 'sink'>): void {
  for (const account of formerAccounts(sink)) {
    const names = secretsOfNamed(account, sink);
    if (names.length === 0) continue;
    const storedAt = new Map(secrets.list().map(({ key, updatedAt }) => [key, updatedAt]));
    for (const { former, now } of names) {
      const formerAt = storedAt.get(former);
      if (formerAt === undefined || formerAt <= (storedAt.get(now) ?? 0)) continue;
      const value = secrets.get(former);
      if (value) secrets.set(now, value, 'daemon-needed');
    }
  }
}

/** What is set for the program now. */
function setNow({ driverId, acpAgentId }: Pick<FormerAccount, 'driverId' | 'acpAgentId'>, sink: DaemonContext['sink']): StoredAccount {
  const row = sink.db
    .query<{ account_json: string }, [string, string]>('SELECT account_json FROM daemon_program_accounts WHERE driver_id = ? AND acp_agent_id = ?')
    .get(driverId, acpAgentId);
  return read(row?.account_json);
}

/** Under which name each secret was stored, and under which it is now. Without those that were taken away since. */
function secretsOfNamed({ id, isStillUsed, program, stored }: ReturnType<typeof formerAccounts>[number], sink: DaemonContext['sink']) {
  if (!program || !isStillUsed) return [];
  const listed = new Set(accountSecretNames(program, setNow(program, sink)));
  const former = accountSecretNames(program, stored, id);
  return accountSecretNames(program, stored)
    .flatMap((name, at) => (listed.has(name) ? [{ former: `drivers.account.${former[at]!}`, now: `drivers.account.${name}` }] : []));
}

/** Call when the version before can't come back any more: it needs them all. Stopped in the middle, it does the rest after the next start. */
export async function letGoOfFormerAccounts(
  { dataDir, drivers, secrets, sink, usageHistory }: Pick<DaemonContext, 'dataDir' | 'drivers' | 'secrets' | 'sink' | 'usageHistory'>,
): Promise<void> {
  for (const account of formerAccounts(sink)) {
    const { row, program, id, stored, isStillUsed } = account;
    // The store may have been locked at the start.
    if (secretsOfNamed(account, sink).some(({ now }) => !secrets.has(now))) continue;
    if (program) {
      // What was set since is under the former name too.
      const all = isStillUsed ? [stored, setNow(program, sink)] : [stored];
      for (const name of new Set(all.flatMap((account) => accountSecretNames(program, account, id)))) secrets.delete(`drivers.account.${name}`);
      if (program.driverId === 'acp') drivers.get('acp')?.forgetAccount?.({ acpAgentId: `${program.acpAgentId}.${id}` });
      const records = isStillUsed ? undefined : recordsOf({ ...program, id, stored }, dataDir);
      if (records) await usageHistory.readLast(records);
      if (sink.isClosed()) return;
    }
    await secrets.allWritten();
    if (sink.isClosed()) return;
    sink.db.query('DELETE FROM daemon_former_accounts WHERE driver_id = ? AND acp_agent_id = ? AND account_id = ?')
      .run(row.driver_id, row.acp_agent_id, id);
  }
}
