import { closeSync, constants, openSync, readFileSync, readlinkSync } from 'node:fs';
import { relative } from 'node:path';
import type { Mount } from './mounts.ts';
import { leadsElsewhere } from './paths.ts';

/**
 * Without the helper, bubblewrap itself makes the mounts. It goes by names, and another command can put a link in the way
 * after they were checked. So the sandbox looks at what it got before the command starts: the kernel lists each mount with a
 * number, the file system, the path in there, and the place. This gets the place of the one it has to be in, as the kernel
 * writes it and as a person does, and how many there are. Then for each one the file system and the path in there, or
 * nothing where any will do, whether it may be missing, and its place in the same two ways.
 */
const CHECK = `gv_stop() {
  printf 'goodvibes: "%s" leads somewhere else by now: there is a link in its way that was not there before\\n' "$1" >&2
  exit 126
}
gv_new='
'
gv_seen=$gv_new$(PATH=/usr/bin:/bin:$PATH cat /proc/self/mountinfo)$gv_new
gv_here= gv_left=$3
{ while read -r gv_name gv_value; do
  if [ "$gv_name" = mnt_id: ]; then gv_here=$gv_value; fi
done < /proc/self/fdinfo/3; } 3< .
if [ "$gv_here" ]; then
  IFS=$gv_new; set -f
  for gv_line in $gv_seen; do
    case $gv_line in "$gv_here "*" $1 r"[ow]*) gv_here= ;; esac
  done
  unset IFS; set +f
  if [ "$gv_here" ]; then gv_stop "$2"; fi
fi
shift 3
while [ "$gv_left" -gt 0 ]; do
  case $gv_seen in
    *" $1 $3 r"[ow]*) ;;
    *" $3 r"[ow]*) if [ "$1" ]; then gv_stop "$4"; fi ;;
    *) if [ ! "$2" ]; then gv_stop "$4"; fi ;;
  esac
  shift 4
  gv_left=$((gv_left - 1))
done
exec "$@"`;

/** Opens a path only to refer to it. */
const O_PATH = 0o10000000;

/** As the kernel writes a path in its list of mounts. */
const listed = (path: string): string => path.replace(/[ \t\n\\]/g, (char) => `\\${char.charCodeAt(0).toString(8).padStart(3, '0')}`);

/** Which file system a path is on, and where in there. */
function placeOf(path: string, mounts: ReadonlyMap<string, readonly string[]>): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, O_PATH | constants.O_NOFOLLOW);
  } catch {
    return undefined;
  }
  try {
    if (readlinkSync(`/proc/self/fd/${fd}`) !== path) throw leadsElsewhere(path);
    const id = /^mnt_id:\s*(\d+)/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))?.[1];
    const [device, root, top] = mounts.get(id ?? '') ?? [];
    if (!device || !root || !top) return undefined;
    const below = relative(top.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(Number.parseInt(code, 8))), path);
    return `${device} ${below ? `${root === '/' ? '' : root}/${listed(below)}` : root}`;
  } finally {
    closeSync(fd);
  }
}

/** A command that starts only if it is in this folder and these mounts are what they were meant to be. */
export function withCheckedMounts(cwd: string, mounts: readonly Mount[], argv: readonly string[]): readonly string[] {
  const known = new Map(readFileSync('/proc/self/mountinfo', 'utf8').split('\n').map((line) => {
    const [id = '', , device = '', root = '', top = ''] = line.split(' ');
    return [id, [device, root, top]] as const;
  }));
  const checks = mounts.flatMap(({ kind, source, path }) => {
    // Bubblewrap follows the link itself here.
    if (kind === 'symlink' || kind === 'link') return [];
    const isOfPerson = kind !== 'tmpfs' && source !== '/dev/null';
    const place = isOfPerson ? placeOf(source, known) : undefined;
    const mayBeMissing = kind.endsWith('-try') || (isOfPerson && place === undefined);
    return [place ?? '', mayBeMissing ? '1' : '', listed(path), path];
  });
  return ['/bin/sh', '-c', CHECK, 'sh', listed(cwd), cwd, String(checks.length / 4), ...checks, ...argv];
}
