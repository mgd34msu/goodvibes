/** For an older version that finds data which a newer one has used. It can't read that, and leaves all of it as it is. */
import { Database } from 'bun:sqlite';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { A_LATER_VERSION, laterVersionIn } from './boot-rollback.ts';
import { OWN_PACKAGE } from './desktop-package.ts';
import { mainDatabase } from './database-registry.ts';
import { lifecycleFile, readLifecycle } from './lifecycle-marker.ts';
import { OWN_APPIMAGE } from './appimage-path.ts';
import { ownCheckout } from './relaunch.ts';

const LOOK_MS = 1_000;
const INSTALL = 'curl -fsSL https://raw.githubusercontent.com/mgd34msu/goodvibes/main/scripts/install.sh | sh';

export class NewerDataError extends Error {
  constructor(usedBy: string) {
    super(newerDataText(usedBy).join(' '));
    this.name = 'NewerDataError';
  }
}

/** Which version has used the data, when this one can't read it any more. */
export function newerVersionIn(dataDir: string, dbPath = join(dataDir, 'goodvibes.db')): string | undefined {
  if (!existsSync(dbPath)) return undefined;
  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true });
    if (mainDatabase(dbPath).structureOf(db) !== 'newer') return undefined;
  } catch {
    // Something else is wrong with it, which whoever opens it says.
    return undefined;
  } finally {
    db?.close();
  }
  return laterVersionIn(readLifecycle(lifecycleFile(dataDir), GOODVIBES_VERSION), GOODVIBES_VERSION);
}

/** What the user is told: what is the matter, and what to do about it. */
export function newerDataText(usedBy: string): readonly [problem: string, remedy: string] {
  const root = ownCheckout()?.root;
  return [
    usedBy === A_LATER_VERSION
      ? `Your data was last used by a later version of GoodVibes than this one (${GOODVIBES_VERSION}), which can't read it.`
      : `Your data was last used by GoodVibes ${usedBy}. This is GoodVibes ${GOODVIBES_VERSION}, which is older and can't read it.`,
    root !== undefined
      ? `To update this checkout: cd '${root}' && git pull && bun install`
      : OWN_PACKAGE ? 'Update the desktop app.' : `To install the newest version: ${INSTALL}`,
  ];
}

/** What decides whether the next start can read the data: the programs, and who has used the data last. */
function filesThatDecide(dataDir: string): readonly string[] {
  const own = ownCheckout()
    ? ['./daemon-migrations.ts', '../../../packages/kernel/src/migrations.ts'].map((file) => join(import.meta.dir, file))
    : [OWN_APPIMAGE?.file ?? process.execPath];
  return [...own, lifecycleFile(dataDir)];
}

/** For a service that would be started again and again: it waits until that can turn out another way. */
export async function untilDataMayBeReadable(dataDir: string): Promise<void> {
  const look = (): string => filesThatDecide(dataDir).map((path) => {
    const file = statSync(path, { throwIfNoEntry: false });
    return `${file?.ino}:${file?.mtimeMs}`;
  }).join(' ');
  const before = look();
  while (look() === before) await pause(LOOK_MS);
}
