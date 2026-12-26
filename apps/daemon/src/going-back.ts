import { join } from 'node:path';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { BootRollbackCoordinator } from './boot-rollback.ts';
import { CheckoutUpdate } from './checkout-update.ts';
import { ownCheckout } from './relaunch.ts';
import { resolveDefaultRollbackTargets } from './rollback-targets.ts';
import { leaveServiceEntryToVersionBefore } from './service-entry.ts';
import { isDaemonSupervised } from './supervised.ts';

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Finishes an update, or going back from one, that was cut off, and goes back from a version that has failed too often or
 * that its last start wanted gone. Says what the user is told when it is the turn of another version now, and this start
 * has to end. Nothing in the data folder may be open.
 */
export async function goBack(dataDir: string, bootRollback: BootRollbackCoordinator, checkout: CheckoutUpdate | undefined): Promise<string | undefined> {
  const otherVersion = await bootRollback.untilInstalled() ?? bootRollback.finishCutOffInstallation();
  if (otherVersion !== undefined) return otherVersion;
  // Where it can't be done, the service still has to start.
  try {
    const undone = await checkout?.goBackFromFailure(dataDir, bootRollback);
    if (undone) return undone.receipt.message;
  } catch (err) {
    console.warn(`[goodvibes-daemon] Could not look whether the last update has to be undone; continuing startup: ${messageOf(err)}`);
  }
  try {
    const result = bootRollback.checkAndApplyRollbackOnly();
    if (result.rolledBack) return result.receipt.message;
  } catch (err) {
    console.warn(`[goodvibes-daemon] Boot rollback check encountered a non-fatal error; continuing startup: ${messageOf(err)}`);
  }
  return undefined;
}

/** systemd ends the programs of 4.4.0 and earlier, a later version ends its own. */
export async function leaveEntryToVersionBefore(): Promise<void> {
  if (!isDaemonSupervised()) return;
  await leaveServiceEntryToVersionBefore().catch((err: unknown) => {
    console.warn(`[goodvibes-daemon] The entry of the service could not be made as it was before: ${messageOf(err)}`);
  });
}

/** For a program that has not loaded the service yet, as that may be what fails. `onWaiting` hears what the user has to do for it. */
export async function goBackBeforeStart(dataDir: string, onWaiting: (why: string) => void): Promise<string | undefined> {
  const place = ownCheckout();
  const bootRollback = new BootRollbackCoordinator({
    dataDir,
    currentVersion: GOODVIBES_VERSION,
    targets: resolveDefaultRollbackTargets({}, dataDir),
    dbPath: join(dataDir, 'goodvibes.db'),
    onWaiting,
  });
  const message = await goBack(dataDir, bootRollback, place && new CheckoutUpdate(place));
  if (message !== undefined) await leaveEntryToVersionBefore();
  return message;
}
