import { readFileSync } from 'node:fs';

const HOST = '/run/goodvibes-host';

/**
 * For tests: a command's arguments as they would be if bubblewrap made all mounts by itself. Where the helper makes them, they
 * are in its list (see `mounts.ts`), so a test that looks for a path in `cmd` alone would never find one.
 */
export function shownArgs({ cmd }: { readonly cmd: readonly string[] }): string[] {
  const at = cmd.findIndex((arg) => arg.startsWith(`${HOST}/real/`));
  if (at < 0) return [...cmd];
  const list = readFileSync((cmd[at] ?? '').slice(`${HOST}/real`.length)).subarray(Number(cmd[at + 1]));
  const fields = list.toString('utf8').split('\0');
  const args: string[] = [];
  // What goes into one folder is there by name only.
  let [from, folder] = ['', ''];
  for (let i = 0; i + 2 < fields.length; i += 3) {
    let [kind = '', source = '', path = ''] = fields.slice(i, i + 3);
    if (kind === 'devices' || kind === 'closed') continue;
    if (kind === 'in') {
      [from, folder] = [source, path];
      continue;
    }
    if (!path.startsWith('/')) [source, path] = [source || `${from}/${path}`, `${folder}/${path}`];
    if (kind === 'tmpfs' || source === `${HOST}/empty`) args.push('--tmpfs', path);
    else if (source === `${HOST}/null`) args.push('--ro-bind', '/dev/null', path);
    else args.push(kind === 'ro' ? '--ro-bind' : `--${kind}`, source.startsWith(`${HOST}/real`) ? source.slice(`${HOST}/real`.length) : source, path);
  }
  // After the list: how much of it is about watching, the folder of the host, the one to start in, the numbers of the
  // calls, the filter and the part that watches.
  return [...cmd.slice(0, cmd.indexOf('--')), ...args, '--', ...cmd.slice(at + 7)];
}
