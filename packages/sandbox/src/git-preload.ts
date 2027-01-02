import forArm64 from './called-git-arm64.so' with { type: 'file' };
import forX64 from './called-git-x64.so' with { type: 'file' };
import { keptLibrary, libraryFor } from './preload-library.ts';

/**
 * A command that has a `git` of its own (`git-closed-files.ts`) finds it as the first one on `PATH`. A program that calls a Git by
 * its full path, or by its name with another `PATH`, comes past it. So all programs of the command load a small library, which
 * starts the command's own one instead (`called-git.c`). Null where no program can load it. With Landlock alone, the one of
 * `landlock-sibling-access.ts` does it.
 */
export const libraryForCalledGit = (home: string): string | null => keptLibrary(home, 'called-git', libraryFor(forX64, forArm64));

/** What starts a command with `first` at the start of its `PATH`, and with `library` so that it finds the `git` in `folder` by any path. */
export const withFirst = (first: string, folder: string, library: string | null): readonly string[] => (library === null
  ? ['/bin/sh', '-c', 'PATH=$1:$PATH; shift; exec "$@"', 'sh', first]
  : ['/bin/sh', '-c', START_WITH_LIBRARY, 'sh', first, folder, library]);

/** The one of GCC that looks for faults in the use of memory gives up where it isn't the first library, unless it is told not to look. */
const START_WITH_LIBRARY = `PATH=$1:$PATH
export GV_CALLED_GIT="$3
$2" LD_PRELOAD="\${LD_PRELOAD:+$LD_PRELOAD:}$3" ASAN_OPTIONS="\${ASAN_OPTIONS:+$ASAN_OPTIONS:}verify_asan_link_order=0"
shift 3
exec "$@"`;
