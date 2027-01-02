import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { listStandInRoots } from './paths.ts';

/**
 * A command can have a `git` of its own that comes first on `PATH` (`git-closed-files.ts`, `git-command.ts`). That one is only there for
 * as long as the command runs. But a build tool such as CMake notes the path of the Git that it finds, and calls it there from then on, in
 * later commands and when the person builds. So another one comes before it, which stays where it is: wherever it is called, it starts
 * the next Git on `PATH`.
 */
const SCRIPT = `#!/bin/sh
# Starts the next Git on PATH. Commands of GoodVibes find this one first, and a build tool can have noted its path.
gv_rest=$PATH:
while [ -n "$gv_rest" ]; do
  gv_one=\${gv_rest%%:*}
  gv_rest=\${gv_rest#*:}
  [ ! -f "$gv_one/git" ] || [ ! -x "$gv_one/git" ] || [ "$gv_one/git" -ef "$0" ] || exec "$gv_one/git" "$@"
done
echo 'git: not found' >&2
exit 127
`;

/** Where it is, or would be. With another name, those that have noted this one would be left without a Git. */
export function lastingGitFolder(home = process.env['HOME']?.trim() || homedir()): string {
  const [root = '/'] = listStandInRoots(home);
  return join(dirname(root), 'git-on-path');
}

/** For `PATH`: that folder, if there is one, and behind it the one with the `git` of the command. */
export const behindLasting = (lasting: string | null, folder: string): string => (lasting === null ? folder : `${lasting}:${folder}`);

const written = new Set<string>();

/** The folder with it. Null where it can't be written, and a command finds its own one first then. */
export function lastingGit(home: string): string | null {
  const folder = lastingGitFolder(home);
  const file = join(folder, 'git');
  if (written.has(file) && existsSync(file)) return folder;
  try {
    if (!existsSync(file) || readFileSync(file, 'utf8') !== SCRIPT) {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      // Another command may be about to start it.
      const next = `${file}.${process.pid}`;
      writeFileSync(next, SCRIPT);
      chmodSync(next, 0o700);
      renameSync(next, file);
    }
    written.add(file);
    return folder;
  } catch {
    return null;
  }
}
