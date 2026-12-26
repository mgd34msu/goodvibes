/*
 * What is known of a relay before anything goes over it. The apps load this at the start, and the rest of this package only
 * for a connection over a relay.
 */

export const RELAY_PAIRING_PREFIX = 'gvrelay1.';
/** What a relay passes on in each direction of one connection. It closes the connection when more comes. */
export const RELAY_PIPE_BYTES_PER_SECOND = 16 * 1024 * 1024;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** True iff `hostname` is an explicit loopback host (`127.0.0.1`, `localhost`, `::1`). */
export function isLoopbackRelayHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.trim().toLowerCase());
}

/**
 * Runtime-neutral relay URL syntax check (protocol `wss:`/`ws:`, no embedded credentials).
 * Server-side callers MUST layer `@goodvibes/sandbox` SSRF host validation on top.
 */
export function validateRelayUrlSyntax(
  rawUrl: string,
  options?: { readonly allowInsecureWs?: boolean | undefined },
): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw new Error('Relay URL cannot be empty');
  const parsed = new URL(trimmed);
  if (parsed.username || parsed.password) {
    throw new Error('Embedded credentials are not allowed in relay URL');
  }
  if (parsed.protocol === 'wss:') return parsed;
  if (parsed.protocol === 'ws:' && options?.allowInsecureWs) return parsed;
  throw new Error(`Relay URL must use ${options?.allowInsecureWs ? 'wss:// or ws://' : 'wss://'} (got ${parsed.protocol})`);
}
