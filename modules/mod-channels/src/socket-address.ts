import { isRestrictedHost } from '@goodvibes/sandbox';

/**
 * The address a service gives out for its connection. The token goes there, so it has to be one of the service's own,
 * and encrypted.
 */
export function socketAddress(service: string, given: string, domains: readonly string[]): URL {
  if (!URL.canParse(given)) throw new Error(`${service} gave an address that is not one.`);
  const url = new URL(given);
  const refused = (what: string): Error => new Error(`${service} gave an address ${what}, so GoodVibes does not connect to it.`);
  if (url.username || url.password) throw refused('with a user name or a password in it');
  if (url.protocol !== 'wss:') throw refused('without encryption');
  if (isRestrictedHost(url.hostname)) throw refused(`inside your own network (${url.hostname})`);
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!domains.some((domain) => host === domain || host.endsWith(`.${domain}`))) {
    throw refused(`that is not its own (${url.hostname})`);
  }
  return url;
}
