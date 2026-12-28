import type { ChangingList } from '@goodvibes/contracts';
import type { EventSink } from '@goodvibes/kernel';
import { isValidWildcardOriginPattern } from './ws-auth-cache.ts';

export const TUNNEL_HOSTNAME_SETTING = 'remote.cloudflareHostname';
/** The addresses of the person's own web server that passes GoodVibes on. */
export const ALLOWED_ORIGINS_SETTING = 'remote.allowedOrigins';

/** The settings of Remote Access that the open screens show together with a list, and are told of like a change of it. */
export const LISTS_OF_SETTINGS: ReadonlyMap<string, ChangingList> = new Map<string, ChangingList>([
  [ALLOWED_ORIGINS_SETTING, 'allowedOrigins'],
  ['remote.stepUpScope', 'passkeys'],
  ['remote.requireStepUpForMutations', 'passkeys'],
  ['remote.relayEnabled', 'relay'],
  ['remote.relayUrl', 'relay'],
]);

type Settings = Pick<EventSink, 'getSetting'>;

const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/** The bare host name of a Cloudflare Tunnel, also when it was given as an address. */
export function parseTunnelHostname(raw: string): string {
  const trimmed = raw.trim();
  let hostname = '';
  try {
    hostname = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`).hostname.toLowerCase();
  } catch { /* said below */ }
  if (!HOSTNAME_RE.test(hostname)) {
    throw new Error(`"${trimmed}" is not the host name of a tunnel. Enter one such as goodvibes.example.com.`);
  }
  return hostname;
}

/**
 * An address as a browser names the pages it has from there: without a path, and without a port that goes without saying.
 * A `*` stands for every name right below a domain. Undefined when no page can come from there.
 */
export function originOf(typed: string): string | undefined {
  const text = typed.trim().replace(/^ws(?=s?:\/\/)/i, 'http');
  const address = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  if (!URL.canParse(address)) return undefined;
  const { protocol, username, password, origin } = new URL(address);
  return /^https?:$/.test(protocol) && !username && !password ? origin : undefined;
}

/** For one that a person adds. */
export function parseAllowedOrigin(typed: string): string {
  const origin = originOf(typed);
  if (origin === undefined) {
    throw new Error('Enter an address as you open it in the browser, such as https://goodvibes.example.com, without a name and password in it.');
  }
  if (!isValidWildcardOriginPattern(origin)) {
    throw new Error('A * can only stand before a domain of your own, as in https://*.example.com.');
  }
  return origin;
}

export function allowedOrigins(sink: Settings): string[] {
  const raw = sink.getSetting<unknown>(ALLOWED_ORIGINS_SETTING, []);
  return Array.isArray(raw) ? raw.filter((o): o is string => typeof o === 'string') : [];
}

/** The Cloudflare Tunnel that the person runs without GoodVibes. */
export function tunnelOrigin(sink: Settings): string | undefined {
  const tunnel = sink.getSetting<unknown>(TUNNEL_HOSTNAME_SETTING, null);
  if (typeof tunnel !== 'string' || !tunnel.trim()) return undefined;
  try {
    return `https://${parseTunnelHostname(tunnel)}`;
  } catch {
    // Stored before it was checked, and not a host name
    return undefined;
  }
}

/** Where GoodVibes may be opened from besides this computer, as the settings say. */
export function readAllowedRemoteOrigins(sink: Settings): string[] {
  const tunnel = tunnelOrigin(sink);
  return [...allowedOrigins(sink), ...(tunnel ? [tunnel] : [])];
}
