import type { EventSink } from '@goodvibes/kernel';

export const TUNNEL_HOSTNAME_SETTING = 'remote.cloudflareHostname';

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

/** Where GoodVibes may be opened from besides this computer: the allowed origins, and the Cloudflare Tunnel. */
export function readAllowedRemoteOrigins(sink: Pick<EventSink, 'getSetting'>): string[] {
  const raw = sink.getSetting<unknown>('remote.allowedOrigins', []);
  const origins = Array.isArray(raw) ? raw.filter((o): o is string => typeof o === 'string') : [];
  const tunnel = sink.getSetting<unknown>(TUNNEL_HOSTNAME_SETTING, null);
  if (typeof tunnel === 'string' && tunnel.trim()) {
    try {
      origins.push(`https://${parseTunnelHostname(tunnel)}`);
    } catch { /* stored before it was checked, and not a host name */ }
  }
  return origins;
}
