/**
 * To which addresses of a remote GoodVibes pushes: those of servers over HTTPS and SSH, and over HTTP in the person's own network. A
 * command of an agent can have written the address, so it may not have Git start a program, or be one that two programs read in
 * different ways. In a folder that they trust, it can lead wherever a push of the agent can. Anywhere else, the repository can come from
 * a stranger, and may lead into the network at home only where the person has entered that server.
 */
import { isIP } from 'node:net';
import { secretValuesInAddress } from '@goodvibes/redaction';
import { BlockedAddressError, type DnsLookupFn, isCloudMetadataHost, isRestrictedHost, readServerAddress, resolveSafeServiceDestination } from '@goodvibes/sandbox';

export type PushAddress =
  | { readonly kind: 'https' | 'http'; readonly host: string; readonly port: string }
  | { readonly kind: 'ssh' };

const MAX_LENGTH = 2048;

export const plainHost = (hostname: string): string => hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');

const refusal = (remote: string, why: string): Error => new Error(`GoodVibes doesn't push to "${remote}": ${why}.`);

const AMBIGUOUS = 'there are characters in its address that programs read in different ways';
const ONLY_THESE = 'GoodVibes pushes only to servers, over HTTPS and SSH';

export const refusesFolder = (remote: string, why = ''): Error => refusal(remote, `its address is a folder on this computer${why}, and ${ONLY_THESE}`);

/** When the settings of the repository do that, and not the address. */
export const startsProgram = (remote: string): Error => refusal(remote, `its settings have Git start a program for it ("remote.${remote}.vcs"), and ${ONLY_THESE}`);

function readWeb(address: string, remote: string): PushAddress {
  if (/[\s\\?#]/.test(address)) throw refusal(remote, AMBIGUOUS);
  const [, scheme = '', authority = '', path = ''] = /^(https?):\/\/([^/]*)([^]*)$/i.exec(address) ?? [];
  const kind = scheme.toLowerCase() === 'http' ? 'http' : 'https';
  const at = authority.indexOf('@');
  const [login, server] = at < 0 ? [undefined, authority] : [authority.slice(0, at), authority.slice(at + 1)];
  if (server.includes('@') || server.includes('%')) throw refusal(remote, AMBIGUOUS);
  if (login?.includes(':') || secretValuesInAddress(`https://${authority}/`).length > 0) {
    throw refusal(remote, `its address has a password or a key in it. Give the remote the address ${kind}://${server}${path}, and have the program that keeps your passwords for Git keep that one too`);
  }
  // The person's name there. Git hands it on to the program that signs in.
  if (login !== undefined && !/^(?:[\w.~+-]|%[0-9a-f]{2})+$/i.test(login)) throw refusal(remote, AMBIGUOUS);
  const [, host = '', port] = /^(\[[^\]]*\]|[^:]*)(?::([^:]*))?$/.exec(server) ?? [];
  const parsed = URL.canParse(address) ? new URL(address) : undefined;
  const usualPort = kind === 'http' ? '80' : '443';
  const isUsual = parsed?.protocol === `${kind}:` && host !== '' && !parsed.hostname.endsWith('.') && host.toLowerCase() === parsed.hostname.toLowerCase()
    && (port === undefined || (/^[1-9]\d{0,4}$/.test(port) && port === (parsed.port || usualPort)));
  if (!parsed || !isUsual) throw refusal(remote, `the server in its address is not written as usual: "${server}"`);
  return { kind, host: parsed.hostname, port: parsed.port || usualPort };
}

/** Throws in words for the person when GoodVibes pushes to no address like this one. Where it leads is for `findServer`. */
export function readPushAddress(written: string, remote: string): PushAddress {
  const address = written.trim();
  if (address === '' || address.length > MAX_LENGTH) throw refusal(remote, 'its address is empty or too long');
  if (/[\x00-\x1f\x7f]/.test(address)) throw refusal(remote, 'there are characters in its address that none can have');
  const program = /^([\w+.-]+)::/.exec(address)?.[1];
  if (program !== undefined) throw refusal(remote, `its address has Git start the program "git-remote-${program}", and ${ONLY_THESE}`);
  if (/^https?:\/\//i.test(address)) return readWeb(address, remote);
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

export interface FindServerOptions {
  /** In a folder that the person trusts, and for a server that they have entered. */
  readonly mayBePrivate: boolean;
  /** Another program connects to it, and the name may not be known here. */
  readonly isByOther: boolean;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** The addresses of the server, where they are known here. Throws in words for the person when GoodVibes doesn't push there. */
export async function findServer(
  remote: string, kind: PushAddress['kind'], host: string, port: string, { mayBePrivate, isByOther, dnsLookupFn, signal }: FindServerOptions,
): Promise<readonly string[]> {
  const name = plainHost(host);
  const refusesPrivate = (): Error => refusal(
    remote,
    `its address leads to ${name}, which is this computer or one in a private network, and you don't trust this folder. Trust it, or enter the address of the server in the sign-in of its Git host: GitHub, GitLab, Forgejo, Bitbucket or Azure DevOps`,
  );
  if (!mayBePrivate && isRestrictedHost(name) && !isCloudMetadataHost(name)) throw refusesPrivate();
  const { addresses } = await resolveSafeServiceDestination(`${kind === 'http' ? 'http' : 'https'}://${isIP(name) === 6 ? `[${name}]` : name}:${port}`, `git remote "${remote}"`, {
    // Without encryption it has to be known where it goes.
    dnsLookupFn, allowUnresolvedDns: isByOther && kind !== 'http', signal,
  }).catch((err: unknown) => {
    throw err instanceof BlockedAddressError ? refusal(remote, `its address leads to ${name}, where a cloud keeps passwords and keys for its computers, and GoodVibes never connects there`) : err;
  });
  if (!mayBePrivate && addresses.some(isRestrictedHost)) throw refusesPrivate();
  if (kind === 'http' && !addresses.every(isRestrictedHost)) {
    throw refusal(remote, `its address begins with http://, and ${name} is not in your own network, so others could read on the way what GoodVibes sends and how it signs in. Give the remote the address with https://`);
  }
  return addresses;
}
