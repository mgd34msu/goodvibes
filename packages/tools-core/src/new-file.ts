import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeFileAtomic } from '@goodvibes/sandbox';
import { inspectMultiWorkspacePathNoSymlinks, type MultiWorkspaceContextLike } from './multi-workspace.ts';

/** Put a file into the project under a name that is still free, wherever `write` may write as well. */
export function writeNewFile(
  ctx: MultiWorkspaceContextLike,
  path: string,
  bytes: Uint8Array,
): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  const inspect = (): ReturnType<typeof inspectMultiWorkspacePathNoSymlinks> =>
    inspectMultiWorkspacePathNoSymlinks(ctx, path, { actionLabel: 'write', requireWritable: true });
  const before = inspect();
  if (!before.ok) return { ok: false, error: before.error };
  if (before.stat) return { ok: false, error: `"${path}" exists already. Choose another name.` };
  mkdirSync(dirname(before.fullPath), { recursive: true });
  // The folders above it exist only now, and nothing may have been put in their place.
  const target = inspect();
  if (!target.ok) return { ok: false, error: target.error };
  writeFileAtomic(target.fullPath, bytes, { mode: 0o644, ensurePrivateParent: false });
  return { ok: true };
}
