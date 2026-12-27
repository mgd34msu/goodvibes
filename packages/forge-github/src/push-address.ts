/**
 * To which addresses of a remote GoodVibes pushes: those of servers over HTTPS and SSH. A command of an agent can have written the
 * address, so it may not lead into the network at home, have Git start a program, or be one that two programs read in different ways.
 */
import { secretValuesInAddress } from '@goodvibes/redaction';
import { isRestrictedHost, readServerAddress } from '@goodvibes/sandbox';

export type PushAddress =
  | { readonly kind: 'https'; readonly host: string; readonly port: string; readonly origin: string }
  | { readonly kind: 'ssh' };

const MAX_LENGTH = 2048;

export const plainHost = (hostname: string): string => hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');

const refusal = (remote: string, why: string): Error => new Error(`GoodVibes doesn't push to "${remote}": ${why}.`);

export const refusesPrivate = (remote: string, host: string): Error => refusal(
  remote,
  `its address leads to ${host}, which is this computer or one in a private network. GoodVibes pushes there only when it is your own GitHub server, whose address you have entered for GitHub (GITHUB_API_BASE)`,
);

const AMBIGUOUS = 'there are characters in its address that programs read in different ways';
const ONLY_THESE = 'GoodVibes pushes only to servers, over HTTPS and SSH';

export const refusesFolder = (remote: string, why = ''): Error => refusal(remote, `its address is a folder on this computer${why}, and ${ONLY_THESE}`);

/** When the settings of the repository do that, and not the address. */
export const startsProgram = (remote: string): Error => refusal(remote, `its settings have Git start a program for it ("remote.${remote}.vcs"), and ${ONLY_THESE}`);

function readHttps(address: string, remote: string, ownHost: string | undefined): PushAddress {
  if (/[\s\\?#]/.test(address)) throw refusal(remote, AMBIGUOUS);
  const [, authority = '', path = ''] = /^https:\/\/([^/]*)([^]*)$/i.exec(address) ?? [];
  const at = authority.indexOf('@');
  const [login, server] = at < 0 ? [undefined, authority] : [authority.slice(0, at), authority.slice(at + 1)];
  if (server.includes('@') || server.includes('%')) throw refusal(remote, AMBIGUOUS);
  if (login?.includes(':') || secretValuesInAddress(`https://${authority}/`).length > 0) {
    throw refusal(remote, `its address has a password or a key in it. Give the remote the address https://${server}${path}, and have the program that keeps your passwords for Git keep that one too`);
  }
  // The person's name there. Git hands it on to the program that signs in.
  if (login !== undefined && !/^(?:[\w.~+-]|%[0-9a-f]{2})+$/i.test(login)) throw refusal(remote, AMBIGUOUS);
  const [, host = '', port] = /^(\[[^\]]*\]|[^:]*)(?::([^:]*))?$/.exec(server) ?? [];
  const parsed = URL.canParse(address) ? new URL(address) : undefined;
  const isUsual = parsed?.protocol === 'https:' && host !== '' && !parsed.hostname.endsWith('.') && host.toLowerCase() === parsed.hostname.toLowerCase()
    && (port === undefined || (/^[1-9]\d{0,4}$/.test(port) && port === (parsed.port || '443')));
  if (!parsed || !isUsual) throw refusal(remote, `the server in its address is not written as usual: "${server}"`);
  const name = plainHost(parsed.hostname);
  if (name !== ownHost && isRestrictedHost(name)) throw refusesPrivate(remote, name);
  return { kind: 'https', host: parsed.hostname, port: parsed.port || '443', origin: `https://${parsed.host}` };
}

/** Throws in words for the person when GoodVibes doesn't push there. `ownHost` is the GitHub server whose address they have entered. */
export function readPushAddress(written: string, remote: string, ownHost?: string): PushAddress {
  const address = written.trim();
  if (address === '' || address.length > MAX_LENGTH) throw refusal(remote, 'its address is empty or too long');
  if (/[\x00-\x1f\x7f]/.test(address)) throw refusal(remote, 'there are characters in its address that none can have');
  const program = /^([\w+.-]+)::/.exec(address)?.[1];
  if (program !== undefined) throw refusal(remote, `its address has Git start the program "git-remote-${program}", and ${ONLY_THESE}`);
  if (/^https:\/\//i.test(address)) return readHttps(address, remote, ownHost);
  const target = readServerAddress(address);
  if (target?.protocol === 'ssh') {
    if (target.user?.includes(':')) throw refusal(remote, 'its address has a password in it, and SSH takes none from there. Give the remote the same address without it');
    return { kind: 'ssh' };
  }
  const scheme = /^([\w+.-]+):\/\//.exec(address)?.[1]?.toLowerCase();
  if (scheme === undefined || scheme === 'file') throw refusesFolder(remote);
  if (scheme === 'ssh') throw refusal(remote, 'its address can\'t be read');
  throw refusal(remote, `its address begins with ${scheme}://, and ${ONLY_THESE}`);
}
