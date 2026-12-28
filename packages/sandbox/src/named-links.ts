/**
 * What a command may read and write is mounted under its real path. A program asks for it by the path it knows, such as
 * `~/.gemini` where that is a link to `~/dotfiles/gemini`.
 */
import { join, relative } from 'node:path';
import type { Mount } from './mounts.ts';
import { isPathAtOrInside, resolveRealOrParent } from './paths.ts';

/** A path and all folders above it, the uppermost first. */
function stepsOf(path: string): readonly string[] {
  const names = path.split('/').filter(Boolean);
  return names.map((_name, i) => `/${names.slice(0, i + 1).join('/')}`);
}

/**
 * The links by which `paths` are found, as links again: whatever is closed at the real place stays closed. `isShown` says
 * whether the command sees a place of the computer as it is there, with its links.
 */
export function namedLinks(paths: readonly string[], mounts: readonly Mount[], isShown: (path: string) => boolean): readonly Mount[] {
  const known = new Map(mounts.flatMap((mount) => (mount.kind === 'symlink' ? [[mount.path, mount]] : [])));
  const made: Mount[] = [];
  /** The path behind the first link on the way, or nothing when there is none that is missing. */
  const follow = (path: string): string | undefined => {
    for (const at of stepsOf(path)) {
      if (isShown(at)) return undefined;
      const source = resolveRealOrParent(at);
      if (source === at) continue;
      if (!known.has(at)) {
        // With something mounted in it, it is a folder there. So the link is one further on.
        if (mounts.some((mount) => isPathAtOrInside(mount.path, at))) continue;
        const link: Mount = { kind: 'symlink', source, path: at };
        known.set(at, link);
        made.push(link);
      }
      return join(source, relative(at, path));
    }
    return undefined;
  };
  for (const path of paths) for (let next: string | undefined = path; next !== undefined;) next = follow(next);
  return made;
}
