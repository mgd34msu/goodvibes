import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { antigravityProfilePaths } from '@goodvibes/driver-antigravity';
import { resolveIsolatedHarnessProfileDir } from '@goodvibes/driver-core';

/** Up to 4.3 a setting could name the one account that all conversations of these ran on, and it had a folder of its own. */
export const PROGRAMS_WITH_NAMED_ACCOUNT = ['claude-code', 'antigravity'] as const;

/** Below GoodVibes' own folders a sandbox could not open the one of Claude Code, so it was elsewhere then. */
export function claudeFolders(dataDir: string, id: string): readonly string[] {
  const digest = createHash('sha256').update(id).digest('hex').slice(0, 32);
  return [
    resolveIsolatedHarnessProfileDir('claude', dataDir, digest),
    resolve(dataDir, 'providers', 'claude', digest),
  ];
}

export function namedAccountFolders(driverId: (typeof PROGRAMS_WITH_NAMED_ACCOUNT)[number], dataDir: string, id: string): readonly string[] {
  return driverId === 'claude-code' ? claudeFolders(dataDir, id) : [antigravityProfilePaths(dataDir, id).profileDir];
}
