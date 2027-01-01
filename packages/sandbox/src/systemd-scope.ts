/**
 * Everything a service of systemd starts belongs to it, and ends with it. What is to go on without the service gets a scope
 * of its own, as other terminal programs give one to each of their windows.
 */
import { existsSync, readFileSync } from 'node:fs';

/**
 * Where the groups of all units are, and by what name `/proc/<number>/cgroup` lists the group systemd has put a process
 * in. Before systemd 243 (as in Red Hat Enterprise Linux 8), that is one of several trees.
 */
export const UNIT_GROUPS = existsSync('/sys/fs/cgroup/cgroup.controllers')
  ? { folder: '/sys/fs/cgroup', name: '' }
  : { folder: '/sys/fs/cgroup/systemd', name: 'name=systemd' };

/** Run in a new scope, brings a process into it: gets its number, and `UNIT_GROUPS`. */
const TAKE_OVER = `
while IFS=: read -r _ name group; do
  [ "$name" = "$3" ] && echo "$1" > "$2$group/cgroup.procs" && exit
done < /proc/self/cgroup
exit 1`;

/**
 * Gives a running process a scope of its own. Not by a message to systemd, which could do it as well: that needs a bus, and
 * not every server has one.
 */
export const takeOver = (pid: string, about: string, ...more: readonly string[]): readonly string[] => [
  'systemd-run', '--user', '--scope', '--quiet', '--collect', ...more, `--description=${about}`, '--property=Delegate=yes', '--',
  '/bin/sh', '-c', TAKE_OVER, 'goodvibes', pid, UNIT_GROUPS.folder, UNIT_GROUPS.name,
];

/** The shell itself. */
const OWN_PID = '$$';
/** Far longer than systemd takes for it. */
const LONGEST_SECONDS = '2';

/**
 * This shell gets itself out of the service before it becomes the program, so that nothing the program starts belongs to the
 * service. When that fails, the program runs all the same. Ctrl-C doesn't end the shell, and the program heeds it as always.
 */
const leaveService = (about: string): string => `
trap : INT QUIT TSTP
${['timeout', LONGEST_SECONDS, ...takeOver(OWN_PID, about)].map((word) => (word === OWN_PID ? word : `'${word}'`)).join(' ')} </dev/null >/dev/null 2>&1
exec "$@"`;

let isUsersService: boolean | undefined;

/** Whether systemd runs this program as a service of the user, so that something of it can go to another unit of theirs. */
function belongsToService(): boolean {
  if (isUsersService !== undefined) return isUsersService;
  let groups = '';
  try {
    groups = readFileSync('/proc/self/cgroup', 'utf8');
  } catch {
    // Not on Linux.
  }
  return isUsersService = groups.split('\n').some((line) => line.split(':')[1] === UNIT_GROUPS.name && /\/user@\d+\.service\/.*\.service$/.test(line));
}

/** How to start a program that is to go on when this one, a service, has ended. `about` is what systemd says of it. */
export const withoutService = (argv: readonly string[], about: string): readonly string[] =>
  (belongsToService() ? ['/bin/sh', '-c', leaveService(about), 'goodvibes', ...argv] : argv);
