import { ipAddressOf, sshHostProblem, sshUserProblem } from '@goodvibes/contracts/ssh-names';

export interface ParsedSshTarget {
  readonly user?: string | undefined;
  readonly host: string;
  readonly port?: number | undefined;
  readonly remoteCwd?: string | undefined;
  readonly destination: string;
}

/** The parts of `ssh://user@host:2222/dir`. */
function partsOfUrl(raw: string): Omit<ParsedSshTarget, 'destination'> {
  const read = <T>(what: () => T): T => {
    try {
      return what();
    } catch {
      throw new Error(`"${raw}" can't be read. It can also be written as user@example.com:2222:~/project.`);
    }
  };
  const url = read(() => new URL(raw));
  if (url.password) throw new Error('A password can\'t be part of the address. --ssh signs in with a key.');
  if (url.search || url.hash) throw new Error('In an address that begins with ssh://, "?" is written as %3F and "#" as %23.');
  const folder = read(() => decodeURIComponent(url.pathname));
  return {
    ...(url.username ? { user: read(() => decodeURIComponent(url.username)) } : {}),
    host: read(() => decodeURIComponent(url.hostname)).replace(/^\[|\]$/g, ''),
    ...(url.port ? { port: Number(url.port) } : {}),
    ...(folder && folder !== '/' ? { remoteCwd: folder.replace(/^\/~(?=\/|$)/, '~') } : {}),
  };
}

/** What stands behind the host: a port, a folder, or both. */
function portAndFolder(after: string): Pick<ParsedSshTarget, 'port' | 'remoteCwd'> {
  const [, port, folder = port === undefined ? after : ''] = /^(\d+)(?::([^]*))?$/.exec(after) ?? [];
  return { ...(port === undefined ? {} : { port: Number(port) }), ...(folder ? { remoteCwd: folder } : {}) };
}

/** The parts of `user@host`, `user@host:/dir`, `user@host:2222:/dir` and the same with an IPv6 address, which needs brackets only before a port or a folder. */
function partsOf(raw: string): Omit<ParsedSshTarget, 'destination'> {
  // The last @ before the end of the host, as for ssh: a user can have one too, and so can a folder.
  const end = raw.search(/:|(?<=^|@)\[/);
  const at = raw.lastIndexOf('@', end === -1 ? raw.length : end);
  const user = at === -1 ? {} : { user: raw.slice(0, at) };
  const rest = raw.slice(at + 1);
  if (ipAddressOf(rest) !== undefined) return { ...user, host: rest };
  if (!rest.startsWith('[')) {
    const colon = rest.indexOf(':');
    return colon === -1 ? { ...user, host: rest } : { ...user, host: rest.slice(0, colon), ...portAndFolder(rest.slice(colon + 1)) };
  }
  const close = rest.indexOf(']');
  if (close === -1) throw new Error(`The "]" is missing in "${raw}".`);
  const after = rest.slice(close + 1);
  if (after && !after.startsWith(':')) throw new Error('Behind the "]" comes a ":" with a port or a folder, as in [2001:db8::7]:~/project.');
  return { ...user, host: rest.slice(1, close), ...portAndFolder(after.slice(1)) };
}

/**
 * What `--ssh` is given: a host as `ssh` takes it, with a user, a port and a folder where they are wanted. Nothing in it
 * can be read as an option of `ssh`, or as a command.
 */
export function parseSshTarget(rawInput: string): ParsedSshTarget {
  const raw = rawInput.trim();
  if (!raw) throw new Error('--ssh needs a computer, such as user@example.com or user@example.com:~/project.');
  if (/\p{Cc}/u.test(raw)) throw new Error('The address after --ssh has an invisible character in it.');
  const { user, host, port, remoteCwd } = /^ssh:\/\//i.test(raw) ? partsOfUrl(raw) : partsOf(raw);

  const problem = (user === undefined ? undefined : sshUserProblem(user)) ?? sshHostProblem(host)
    ?? (host.includes(':') && ipAddressOf(host) === undefined ? `"${host}" is not an IP address.` : undefined)
    ?? (port !== undefined && (port < 1 || port > 65_535) ? 'The port is a number from 1 to 65535.' : undefined);
  if (problem !== undefined) throw new Error(`"${raw}" can't be used with --ssh. ${problem}`);
  if (remoteCwd !== undefined && /\p{Cc}/u.test(remoteCwd)) throw new Error('The folder after --ssh has an invisible character in it.');
  // The shell there begins in the home folder, and `~` would stay a letter in quotes.
  const folder = remoteCwd?.replace(/^~(?:\/+|$)/, '');

  return {
    ...(user !== undefined ? { user } : {}),
    host,
    ...(port !== undefined ? { port } : {}),
    ...(folder?.trim() ? { remoteCwd: folder } : {}),
    destination: user !== undefined ? `${user}@${host}` : host,
  };
}
