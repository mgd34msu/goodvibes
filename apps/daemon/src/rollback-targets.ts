import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { RollbackTargetFile } from './boot-rollback.ts';
import type { DaemonOptions } from './daemon-context.ts';
import { isRegularNonSymlinkFile } from './database-backup.ts';

const POSIX_RUNTIME_SIBLINGS = ['goodvibes-daemon', 'goodvibes', 'goodvibes-agent'] as const;
const WIN32_RUNTIME_SIBLINGS = ['goodvibes-daemon.exe', 'goodvibes.exe', 'goodvibes-agent.exe'] as const;

export function resolveRuntimeBinaryPath(candidatePath: string): string {
  try {
    const st = lstatSync(candidatePath);
    if (st.isSymbolicLink()) {
      const resolved = realpathSync(candidatePath);
      if (isRegularNonSymlinkFile(resolved)) {
        return resolved;
      }
    }
  } catch {
    // Keep candidatePath unchanged if missing or inaccessible
  }
  return candidatePath;
}

function expandSiblingRuntimeTargets(primaryPath: string): readonly RollbackTargetFile[] {
  const effectivePrimary = resolveRuntimeBinaryPath(primaryPath);
  const primaryLabel = basename(effectivePrimary);
  const targets: RollbackTargetFile[] = [{ label: primaryLabel, path: effectivePrimary }];
  const lowerPrimary = primaryLabel.toLowerCase();
  const siblings = lowerPrimary.endsWith('.exe') ? WIN32_RUNTIME_SIBLINGS : POSIX_RUNTIME_SIBLINGS;
  if (!siblings.some((name) => name === lowerPrimary)) {
    return targets;
  }
  const runtimeDir = dirname(effectivePrimary);
  for (const siblingName of siblings) {
    if (siblingName === lowerPrimary) continue;
    const siblingPath = join(runtimeDir, siblingName);
    if (isRegularNonSymlinkFile(siblingPath) || isRegularNonSymlinkFile(`${siblingPath}.previous`)) {
      targets.push({ label: siblingName, path: siblingPath });
    }
  }
  return targets;
}

/** The programs of a release that go back together. */
export function resolveDefaultRollbackTargets(options: Pick<DaemonOptions, 'rollbackTargets' | 'autoUpdate'>): readonly RollbackTargetFile[] | undefined {
  if (options.rollbackTargets !== undefined) return options.rollbackTargets;
  if (options.autoUpdate?.binaryPath) {
    return expandSiblingRuntimeTargets(options.autoUpdate.binaryPath);
  }
  const execBase = basename(process.execPath).toLowerCase();
  if (execBase && !execBase.startsWith('bun') && !execBase.startsWith('node')) {
    return expandSiblingRuntimeTargets(process.execPath);
  }
  return undefined;
}
