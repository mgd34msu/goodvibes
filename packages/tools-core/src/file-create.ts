import { basename, dirname } from 'node:path';
import { openOrMakeFolder, writeWholeIn } from '@goodvibes/sandbox';
import { inspectWorkspacePath } from './symlink-paths.ts';
import type { MultiWorkspaceContextLike } from './multi-workspace.ts';

/** Put a file into the project under a name that is still free, wherever `write` may write as well. */
export function writeNewFile(
  ctx: MultiWorkspaceContextLike,
  path: string,
  bytes: Uint8Array,
): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  const isTaken = { ok: false, error: `"${path}" exists already. Choose another name.` } as const;
  const target = inspectWorkspacePath(ctx, path, { actionLabel: 'write', requireWritable: true });
  if (!target.ok) return { ok: false, error: target.error };
  if (target.stat) return isTaken;
  const folder = openOrMakeFolder(dirname(target.fullPath), dirname(target.realPath), target.matchedRoot);
  try {
    const name = basename(target.realPath);
    if (folder.has(name)) return isTaken;
    writeWholeIn(folder, name, bytes);
    return { ok: true };
  } finally {
    folder.close();
  }
}
